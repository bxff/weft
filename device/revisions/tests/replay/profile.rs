use super::*;
use std::time::Instant;
#[test]
#[ignore = "run in release mode to profile the log"]
fn log_writes_and_read() {
    for n in [100, 200, 400, 800, 1600] {
        let mut log = Log::new(vault());
        let mut previous = None;
        let (mut save_time, mut read_time) = (0f64, 0f64);
        for seq in 1..=n {
            let value=format!("{{\"visibleName\":\"the same notebook\",\"type\":\"DocumentType\",\"lastModified\":\"{seq}\"}}").into_bytes();
            let mut b = Batch::default();
            b.put("metadata".into(), previous, Some(value.clone()))
                .unwrap();
            let start = Instant::now();
            let p = log
                .prepare(
                    weft_revisions::log::WriteContext::new(&[1; 32], seq, (0, 0), seq, 0),
                    "edit",
                    b,
                )
                .unwrap();
            log.receive(&p.save, &p.objects).unwrap();
            save_time += start.elapsed().as_secs_f64();
            let start = Instant::now();
            let bytes = log.read("", "metadata", |_| unreachable!()).unwrap();
            read_time += start.elapsed().as_secs_f64();
            assert_eq!(bytes.as_ref(), Some(&value));
            previous = Some(value);
        }
        println!("current {n} {:.3} {:.3}", save_time, read_time);
    }
}
