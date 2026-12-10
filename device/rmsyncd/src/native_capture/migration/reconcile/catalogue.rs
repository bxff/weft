//! Compare catalogue fields independently of reference bytes and local UI state.

use super::*;
use crate::store::bump_metadata_version;
use serde_json::Value;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Fields {
    #[serde(skip_serializing_if = "Option::is_none")]
    parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    visible_name: Option<String>,
}

#[derive(Default, Serialize)]
pub(super) struct Changes {
    editor: BTreeMap<String, Fields>,
    stock: BTreeMap<String, Fields>,
}

impl Changes {
    pub(super) fn is_empty(&self) -> bool {
        self.editor.is_empty() && self.stock.is_empty()
    }

    fn entry(&mut self, id: &str, direction: Direction) -> &mut Fields {
        match direction {
            Direction::ToEditor => &mut self.editor,
            Direction::ToStock => &mut self.stock,
        }
        .entry(id.to_owned())
        .or_default()
    }

    pub(super) fn render(
        &self,
        archive: &Archive,
        held: &mut BTreeSet<String>,
    ) -> io::Result<Vec<((Direction, PathBuf), Vec<u8>)>> {
        let mut rendered = Vec::new();
        let relevant: BTreeSet<_> = held
            .iter()
            .chain(self.editor.keys())
            .chain(self.stock.keys())
            .cloned()
            .collect();
        for id in relevant {
            if !same_chain(&archive.record, self, &id) {
                continue;
            }
            let left = self.editor.get(&id);
            let right = self.stock.get(&id);
            let path = PathBuf::from(format!("{id}.metadata"));
            let Some((mut editor, mut stock)) = read_pair(archive, &path)? else {
                continue;
            };
            if let Some(edit) = left {
                patch(&mut editor, edit)?;
                rendered.push((
                    (Direction::ToEditor, path.clone()),
                    serde_json::to_vec(&editor)?,
                ));
            }
            if let Some(edit) = right {
                patch(&mut stock, edit)?;
                rendered.push((
                    (Direction::ToStock, path.clone()),
                    serde_json::to_vec(&stock)?,
                ));
            }
            if same_shared_metadata(editor, stock) && same_material(&archive.record, &id, &path) {
                held.remove(&id);
            }
        }
        Ok(rendered)
    }
}

pub(super) fn plan(base: &Archive, observed: &Archive) -> io::Result<Changes> {
    let empty = Changes::default();
    let mut changes = Changes::default();
    for (id, heads) in &observed.record.documents {
        let Some(prior) = base.record.documents.get(id) else {
            continue;
        };
        let Some(((old_editor, old_stock), (editor, stock))) = prior
            .editor
            .as_ref()
            .zip(prior.stock.as_ref())
            .zip(heads.editor.as_ref().zip(heads.stock.as_ref()))
        else {
            continue;
        };
        if old_editor.folder != editor.folder
            || old_stock.folder != stock.folder
            || editor.folder != stock.folder
            || !same_chain(&base.record, &empty, id)
            || chain(&observed.record, &empty.editor, Direction::ToEditor, id).is_none()
            || chain(&observed.record, &empty.stock, Direction::ToStock, id).is_none()
        {
            continue;
        }
        let is_folder = editor.folder;
        let path = PathBuf::from(format!("{id}.metadata"));
        let (Some((before_editor, before_stock)), Some((editor, stock))) =
            (read_pair(base, &path)?, read_pair(observed, &path)?)
        else {
            continue;
        };
        if ["parent", "visibleName"]
            .iter()
            .all(|key| editor[*key] == stock[*key])
            || !same_creation([&before_editor, &before_stock, &editor, &stock])
            || (!is_folder && !same_document_kind(base, observed, id)?)
        {
            continue;
        }
        for key in ["parent", "visibleName"] {
            let Some((direction, chosen)) = select(
                &before_editor[key],
                &before_stock[key],
                &editor[key],
                &stock[key],
            ) else {
                continue;
            };
            let valid = if key == "parent" {
                chosen.is_empty() || crate::stock_intake::uuid(chosen)
            } else {
                !chosen.trim().is_empty()
                    && chosen.encode_utf16().count() <= 256
                    && !chosen.chars().any(char::is_control)
            };
            let target = match direction {
                Direction::ToEditor => &editor,
                Direction::ToStock => &stock,
            };
            if !valid || !can_bump(target) {
                continue;
            }
            let edit = changes.entry(id, direction);
            if key == "parent" {
                edit.parent = Some(chosen.to_owned());
            } else {
                edit.visible_name = Some(chosen.to_owned());
            }
        }
    }
    // Check the composed graphs. Two individually valid moves can form a
    // cycle together. Remove every conflicting move, then recheck dependents.
    loop {
        let rejected: BTreeSet<_> = changes
            .editor
            .iter()
            .chain(&changes.stock)
            .filter(|(id, edit)| {
                edit.parent.is_some() && !same_chain(&observed.record, &changes, id)
            })
            .map(|(id, _)| id.clone())
            .collect();
        if rejected.is_empty() {
            break;
        }
        for id in rejected {
            for side in [&mut changes.editor, &mut changes.stock] {
                if let Some(edit) = side.get_mut(&id) {
                    edit.parent = None;
                }
            }
        }
    }
    let rejected: BTreeSet<_> = changes
        .editor
        .keys()
        .chain(changes.stock.keys())
        .filter(|id| !same_chain(&observed.record, &changes, id))
        .cloned()
        .collect();
    for side in [&mut changes.editor, &mut changes.stock] {
        side.retain(|id, edit| {
            !rejected.contains(id) && (edit.parent.is_some() || edit.visible_name.is_some())
        });
    }
    Ok(changes)
}

fn select<'a>(
    old_editor: &Value,
    old_stock: &Value,
    editor: &'a Value,
    stock: &'a Value,
) -> Option<(Direction, &'a str)> {
    if old_editor != old_stock || !old_editor.is_string() || editor == stock {
        return None;
    }
    if editor == old_editor {
        Some((Direction::ToEditor, stock.as_str()?))
    } else if stock == old_editor {
        Some((Direction::ToStock, editor.as_str()?))
    } else {
        None
    }
}

fn same_chain(record: &Migration, changes: &Changes, doc: &str) -> bool {
    let Some(editor) = chain(record, &changes.editor, Direction::ToEditor, doc) else {
        return false;
    };
    chain(record, &changes.stock, Direction::ToStock, doc).as_ref() == Some(&editor)
}

fn chain<'a>(
    record: &'a Migration,
    changes: &'a BTreeMap<String, Fields>,
    direction: Direction,
    doc: &'a str,
) -> Option<Vec<&'a str>> {
    let mut current = doc;
    let mut parents = Vec::new();
    let mut visited = BTreeSet::new();
    while !current.is_empty() {
        if !visited.insert(current) {
            return None;
        }
        let heads = record.documents.get(current)?;
        let state = match direction {
            Direction::ToEditor => heads.editor.as_ref(),
            Direction::ToStock => heads.stock.as_ref(),
        }?;
        if state.disposition != Disposition::Present || (current != doc && !state.folder) {
            return None;
        }
        let parent = changes
            .get(current)
            .and_then(|edit| edit.parent.as_deref())
            .or(state.parent.as_deref())?;
        parents.push(parent);
        current = parent;
    }
    Some(parents)
}

fn read_pair(archive: &Archive, path: &Path) -> io::Result<Option<(Value, Value)>> {
    Ok(
        catalogue_file(&archive.record.editor, &archive.editor.file, path)?.zip(catalogue_file(
            &archive.record.stock,
            &archive.stock.file,
            path,
        )?),
    )
}

fn same_creation(metadata: [&Value; 4]) -> bool {
    let values = metadata.map(|value| value.get("createdTime"));
    if values.iter().all(|value| value.is_none()) {
        return true;
    }
    let times = values.map(|value| {
        value.and_then(|value| match value {
            Value::String(time) => time.parse::<u64>().ok(),
            Value::Number(time) => time.as_u64(),
            _ => None,
        })
    });
    times[0].is_some() && times.iter().all(|time| *time == times[0])
}

fn same_document_kind(base: &Archive, observed: &Archive, id: &str) -> io::Result<bool> {
    let path = PathBuf::from(format!("{id}.content"));
    let (Some((before_editor, before_stock)), Some((editor, stock))) =
        (read_pair(base, &path)?, read_pair(observed, &path)?)
    else {
        return Ok(false);
    };
    let kinds =
        [&before_editor, &before_stock, &editor, &stock].map(|value| value["fileType"].as_str());
    Ok(matches!(kinds[0], Some("notebook" | "pdf" | "epub"))
        && kinds.iter().all(|kind| *kind == kinds[0]))
}

fn can_bump(metadata: &Value) -> bool {
    metadata
        .get("version")
        .is_none_or(|version| version.as_u64().is_some_and(|value| value < u64::MAX))
}

fn patch(value: &mut Value, fields: &Fields) -> io::Result<()> {
    if let Some(parent) = &fields.parent {
        value["parent"] = Value::String(parent.clone());
    }
    if let Some(name) = &fields.visible_name {
        value["visibleName"] = Value::String(name.clone());
    }
    bump_metadata_version(value)
}

fn same_shared_metadata(mut editor: Value, mut stock: Value) -> bool {
    let (Some(a), Some(b)) = (editor.as_object_mut(), stock.as_object_mut()) else {
        return false;
    };
    for field in ["version", "lastModified", "lastOpened", "lastOpenedPage"] {
        a.remove(field);
        b.remove(field);
    }
    a == b
}

fn same_material(record: &Migration, id: &str, metadata: &Path) -> bool {
    record
        .editor
        .iter()
        .filter(|(path, _)| belongs(path, id) && *path != metadata)
        .eq(record
            .stock
            .iter()
            .filter(|(path, _)| belongs(path, id) && *path != metadata))
}
