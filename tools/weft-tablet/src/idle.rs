// Only a fresh timeout followed by its own sleep transition can wake a
// display. Ignore manual sleep, stale events, and restarts of the editor.
#[derive(Default)]
pub struct Idle(Option<(u64, u64)>);

impl Idle {
    pub fn wake(&mut self, line: &str, now: u64) -> bool {
        let Ok(event) = serde_json::from_str::<serde_json::Value>(line) else {
            return false;
        };
        let number = |k: &str| event[k].as_str()?.parse::<u64>().ok();
        let (Some(pid), Some(time)) = (number("_PID"), number("__REALTIME_TIMESTAMP")) else {
            return false;
        };
        // journald emits a byte array instead of a JSON string when Xochitl
        // includes ANSI colour escapes (observed on Paper Pro firmware).
        let bytes;
        let msg = match &event["MESSAGE"] {
            serde_json::Value::String(msg) => msg.as_str(),
            serde_json::Value::Array(values) => {
                let Some(decoded) = values
                    .iter()
                    .map(|v| v.as_u64().and_then(|byte| u8::try_from(byte).ok()))
                    .collect::<Option<Vec<_>>>()
                else {
                    return false;
                };
                bytes = decoded;
                let Ok(msg) = std::str::from_utf8(&bytes) else {
                    return false;
                };
                msg
            }
            _ => return false,
        };
        if !msg.contains("rm.batterymanager") {
            return false;
        }
        if msg.contains("Light sleep timer timed out") {
            self.0 = Some((pid, time));
        } else if let Some((_, next)) = msg.split_once("Changing display state from ") {
            return self.0.take().is_some_and(|(source, start)| {
                source == pid
                    && time.wrapping_sub(start) < 1_500_000
                    && now.wrapping_sub(time) < 1_000_000
                    && (next.starts_with("Normal to DeepSleep")
                        || next.starts_with("Normal to LightSleep"))
            });
        } else if msg.to_ascii_lowercase().contains("power button") {
            self.0 = None;
        }
        false
    }
}

#[test]
fn only_automatic_sleep_is_reversed() {
    let timer = "Light sleep timer timed out";
    let sleep = "Changing display state from Normal to DeepSleep";
    let mut idle = Idle::default();
    let mut send = |msg, pid, t: u64, lag| {
        idle.wake(&serde_json::json!({
        "_PID":pid,"__REALTIME_TIMESTAMP":t.to_string(),"MESSAGE":format!("rm.batterymanager {msg}")
    }).to_string(), t + lag)
    };
    assert!(!send(sleep, "1", 0, 0));
    assert!(!send(timer, "1", 10, 0));
    assert!(send(sleep, "1", 250_000, 0));
    assert!(!send(sleep, "1", 300_000, 0));
    send(timer, "1", 400_000, 0);
    assert!(!send(sleep, "2", 500_000, 0));
    send(timer, "2", 600_000, 0);
    assert!(!send(sleep, "2", 700_000, 2_000_000));
    send(timer, "2", 800_000, 0);
    send("Power button pressed", "2", 810_000, 0);
    assert!(!send(sleep, "2", 850_000, 0));
}

#[test]
fn journalctl_binary_messages_from_colored_xochitl_are_not_lost() {
    let mut idle = Idle::default();
    let event = |msg: &str, pid: &str, timestamp: u64| {
        serde_json::json!({
            "_PID":pid,
            "__REALTIME_TIMESTAMP":timestamp.to_string(),
            "MESSAGE":format!("18:09:35.994 \x1b[01;32mrm.batterymanager        {msg}\x1b[0;37m").into_bytes(),
        }).to_string()
    };
    let timer = event("Light sleep timer timed out", "339", 1798394975994511);
    let sleep = event(
        "Changing display state from Normal to DeepSleep",
        "339",
        1798394976191000,
    );
    assert!(!idle.wake(&sleep, 1798394976191000));
    assert!(!idle.wake(&timer, 1798394975994511));
    assert!(idle.wake(&sleep, 1798394976191000));
    // A manual button press or editor restart must not be reversed.
    assert!(!idle.wake(&timer, 1798394975994511));
    assert!(!idle.wake(
        &event("Power button pressed", "339", 1798394976000000),
        1798394976000000
    ));
    assert!(!idle.wake(&sleep, 1798394976191000));
    assert!(!idle.wake(&timer, 1798394975994511));
    assert!(!idle.wake(
        &event(
            "Changing display state from Normal to DeepSleep",
            "340",
            1798394976191000
        ),
        1798394976191000
    ));
    assert!(!idle.wake(
        r#"{"_PID":"339","__REALTIME_TIMESTAMP":"1798394976191000","MESSAGE":[256]}"#,
        1798394976191000
    ));
}

#[test]
fn recorded_paper_pro_idle_transition_is_detected() {
    let mut idle = Idle::default();
    let mut results = Vec::new();
    for line in include_str!("../tests/paper-pro-idle-events.jsonl").lines() {
        let event: serde_json::Value = serde_json::from_str(line).unwrap();
        let t: u64 = event["__REALTIME_TIMESTAMP"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        results.push(idle.wake(line, t + 50_000));
    }
    assert_eq!(results, [false, true]);
}
