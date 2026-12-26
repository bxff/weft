//! A list model for two offline writers. The shared prefix has two real
//! strokes on each layer, one editable by each writer. Moves and erases
//! retire a placement. They never remove its position from the list.
use super::*;
use crate::codec::{encode_page, Fields};

const LAYERS: [Key; 2] = [(0, 11), (2, 14)];

#[derive(Clone)]
struct Mark {
    id: Key,
    left: Key,
    layer: Layer,
    // An erased placement loses its payload and its move link on disk.
    ink: Option<(Vec<u8>, Option<Key>)>,
}

impl Mark {
    fn write(&self, writer: &mut Writer, local: impl Fn(Key) -> Key) {
        let id = local(self.id);
        Item {
            header: [0, 1, 2, 5],
            parent: local(LAYERS[self.layer as usize]),
            links: Links {
                id,
                left: local(self.left),
                right: END,
                deleted: self.ink.is_none().into(),
            },
            value: match &self.ink {
                Some((data, origin)) => Value::Line((data, None), id, origin.map(local)),
                None => Value::Empty,
            },
        }
        .write(writer);
    }
}

#[derive(Clone, Default)]
pub(super) struct Scene {
    marks: Vec<Mark>,
    hidden: [Option<Key>; 2],
}

// v2 fineliner. Six distinct samples with speed, width, direction and pressure.
fn stroke_data(style: u8) -> Vec<u8> {
    let mut w = Writer::default();
    w.data.extend([3, 0x14]);
    w.data.extend(17u32.to_le_bytes());
    w.data
        .extend([0x24, [0, 1, 4, 6][usize::from(style % 4)], 0, 0, 0, 0x38]);
    w.data.extend(2f64.to_le_bytes());
    w.data.push(0x44);
    w.data.extend(0f32.to_le_bytes());
    w.sub(0x5c, |w| {
        for i in 0..6u8 {
            let x = f32::from(style) * 2. - 256. + f32::from(i) * 6.;
            let y = 120. + f32::from(style) * 3. + f32::from(i * i);
            w.data.extend(x.to_le_bytes());
            w.data.extend(y.to_le_bytes());
            w.data.extend([20 + i, 0, 20, 0, 16 + i, 100 + i]);
        }
    });
    w.data
}

// Read each selection before the model replaces or retires it. A slot in
// the writer's list and the clock of a placement are different numbers.
pub(super) fn trace(mut out: String, history: &History) -> String {
    use std::fmt::Write;
    let name = |(author, clock): Key| format!("{}{clock}", ["S", "A", "B"][author as usize - 2]);
    for (index, ops) in history.iter().enumerate() {
        let (heading, indent) = if index == 0 {
            ("├─ A", "│  ")
        } else {
            ("└─ B", "   ")
        };
        write!(out, "\n{heading}").unwrap();
        let mut scene = Scene::shared();
        let mut owned = vec![index, index + 2];
        for (i, (id, op)) in steps(index, ops).enumerate() {
            let branch = if i + 1 == ops.len() {
                "└─"
            } else {
                "├─"
            };
            write!(out, "\n{indent}{branch} {op:?}").unwrap();
            if let Move(slot, _) | Erase(slot) = op {
                write!(out, " {}", name(scene.marks[owned[usize::from(slot)]].id)).unwrap();
            }
            scene.edit(id, op, &mut owned);
            if matches!(op, Draw(..) | Move(..)) {
                let arrow = if matches!(op, Draw(..)) {
                    " → "
                } else {
                    "→"
                };
                write!(out, "{arrow}{}", name(scene.marks.last().unwrap().id)).unwrap();
            }
        }
    }
    out
}

impl Scene {
    pub(super) fn shared() -> Self {
        let mut scene = Self::default();
        for (i, layer) in [Lower, Lower, Upper, Upper].into_iter().enumerate() {
            scene.append(
                (2, 18 + i as u64),
                layer,
                stroke_data(11 + 27 * i as u8),
                None,
            );
        }
        scene
    }

    fn append(&mut self, id: Key, layer: Layer, data: Vec<u8>, origin: Option<Key>) {
        let left = self
            .marks
            .iter()
            .rev()
            .find(|m| m.layer == layer)
            .map_or(END, |m| m.id);
        self.marks.push(Mark {
            id,
            left,
            layer,
            ink: Some((data, origin)),
        });
    }

    pub(super) fn translate(&mut self, from: usize, id: Key, layer: Layer, dx: f32) {
        let previous = &mut self.marks[from];
        let (mut data, original) = previous.ink.take().unwrap();
        let origin = original.unwrap_or(previous.id);
        for p in data[30..].chunks_exact_mut(14) {
            let x = f32::from_le_bytes(p[..4].try_into().unwrap());
            p[..4].copy_from_slice(&(x + dx).to_le_bytes());
        }
        self.append(id, layer, data, Some(origin));
    }

    pub(super) fn retire(&mut self, id: Key) {
        let item = self.marks.iter_mut().find(|m| m.id == id).unwrap();
        assert!(item.ink.take().is_some());
    }

    pub(super) fn edit(&mut self, id: Key, op: Edit, owned: &mut Vec<usize>) {
        match op {
            Draw(layer, style) => {
                owned.push(self.marks.len());
                self.append(id, layer, stroke_data(style), None);
            }
            Move(index, layer) => {
                let position = &mut owned[usize::from(index)];
                self.translate(*position, id, layer, 12.);
                *position = self.marks.len() - 1;
            }
            Erase(index) => self.marks[owned.remove(usize::from(index))].ink = None,
            Hide(layer) => self.hidden[layer as usize] = Some(id),
        }
    }

    // Each writer appends a chain to a nonempty shared prefix. Concurrent
    // chains with the same left origin follow wire UUID order, independent
    // of local author numbers. No call to the sequence or merge algorithms.
    pub(super) fn join(mut first: Self, second: Self) -> Self {
        for (a, b) in first.marks.iter_mut().zip(&second.marks).take(4) {
            if b.ink.is_none() {
                a.ink = None;
            }
        }
        first.marks.extend(second.marks.into_iter().skip(4));
        for (a, b) in first.hidden.iter_mut().zip(second.hidden) {
            if let Some(new) = b {
                if a.is_none_or(|old| new.1 > old.1) {
                    *a = Some(new);
                }
            }
        }
        first
    }

    pub(super) fn file(&self, swapped: bool) -> Vec<u8> {
        // Slot 1 owns the shared migration. The other editor uses slot 2
        // for itself and slot 4 for the creator of the layer and its ink.
        let mut names = [[1; 16], [2; 16], [3; 16], [4; 16]];
        if swapped {
            names.swap(1, 3);
        }
        let local = |(author, clock): Key| {
            let slot = if author == 0 {
                0
            } else {
                names.iter().position(|u| u[0] == author as u8).unwrap() as u16 + 1
            };
            (slot, clock)
        };
        let mut fields = Fields::default();
        fields.blank(&names, None);
        fields.layer((f64::from(local(LAYERS[1]).0), 14.), (0., 13.), false);
        let mut bytes = Fields::default();
        encode_page(&fields, &mut bytes).unwrap();
        let table = authors(&bytes.bytes).unwrap();
        let mut page = read(&bytes.bytes);
        for (node, hidden) in LAYERS.into_iter().zip(self.hidden) {
            if let Some(stamp) = hidden {
                page.layers[&local(node)].fields.insert(
                    0x3c,
                    Register {
                        stamp: local(stamp),
                        value: Field::Raw(&[0x21, 0]),
                    },
                );
            }
        }
        let mut writer = Writer {
            data: page.write(&table, &table, 0).unwrap(),
            ..Default::default()
        };
        for mark in &self.marks {
            mark.write(&mut writer, local);
        }
        writer.data
    }

    // Append a pen to the actual returned bytes. Re-encoding the page
    // through the list model would discard the independent reader's changes.
    pub(super) fn draw_on_return(&mut self, bytes: &[u8]) -> Vec<u8> {
        let table = authors(bytes).unwrap();
        self.edit((3, 24), Draw(Lower, 91), &mut Vec::new());
        let mut writer = Writer {
            data: bytes.to_vec(),
            ..Default::default()
        };
        self.marks
            .last()
            .unwrap()
            .write(&mut writer, |(author, clock)| {
                if author == 0 {
                    return (0, clock);
                }
                let (&slot, _) = table
                    .iter()
                    .find(|(_, name)| **name == [author as u8; 16])
                    .unwrap();
                (slot, clock)
            });
        writer.data
    }

    pub(super) fn check(&self, bytes: &[u8]) -> Result<(), &'static str> {
        let dictionary = authors(bytes).ok_or("author table")?;
        let names = (1..=4).map(|i| (i, [i as u8; 16])).collect();
        let slots = Slots::new(&dictionary, &names).ok_or("writer UUID")?;
        let page = Page::read(bytes, &slots).ok_or("page")?;
        if page.trees.len() != 2
            || page.layers.len() != 3
            || page.items.len() != self.marks.len() + 2
        {
            return Err("record count");
        }
        let groups = page.items.values().filter(|item| item.parent == ROOT);
        if !groups.map(|item| item.links.id).eq([(0, 13), (2, 16)]) {
            return Err("root layer order");
        }
        for (i, layer) in LAYERS.into_iter().enumerate() {
            let link = [(0, 13), (2, 16)][i];
            let group = page.items.get(&link).ok_or("layer membership")?;
            if group.value != Value::Group(layer)
                || group.parent != ROOT
                || page.trees.get(&layer).is_none_or(|t| t.parent != ROOT)
            {
                return Err("layer parent");
            }
            let visible = page
                .layers
                .get(&layer)
                .and_then(|l| l.fields.get(&0x3c))
                .ok_or("layer visibility")?;
            let expected = self.hidden[i];
            if visible.stamp != expected.unwrap_or(END)
                || visible.value != Field::Raw(&[0x21, u8::from(expected.is_none())])
            {
                return Err("layer visibility");
            }
            // Keep physical order within each layer, including erased anchors.
            let mut actual = page.items.values().filter(|m| m.parent == layer);
            for mark in self.marks.iter().filter(|m| m.layer as usize == i) {
                let item = actual.next().ok_or("missing pen")?;
                if item.links.id != mark.id
                    || item.links.left != mark.left
                    || item.links.right != END
                {
                    return Err("layer order and pen identity");
                }
                match (&mark.ink, item.value) {
                    (None, Value::Empty) if item.links.deleted == 1 => (),
                    (Some((data, origin)), Value::Line((pen, None), stamp, moved)) => {
                        if pen != data || stamp != mark.id {
                            return Err("stroke data");
                        }
                        if moved != *origin {
                            return Err("move origin");
                        }
                    }
                    _ => return Err("pen erasure"),
                }
            }
            if actual.next().is_some() {
                return Err("extra pen");
            }
        }
        Ok(())
    }
}
