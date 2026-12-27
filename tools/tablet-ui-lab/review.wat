;; Review a book five pages at a time, clamping at either end.
(module
  (func (export "press") (param $button i32) (param $page i32)
        (param $count i32) (param $unused i32) (result i32)
    (if (result i32) (local.get $button)
      (then
        (if (result i32) (i32.gt_s (i32.add (local.get $page) (i32.const 5)) (local.get $count))
          (then (local.get $count)) (else (i32.add (local.get $page) (i32.const 5)))))
      (else
        (if (result i32) (i32.le_s (local.get $page) (i32.const 5))
          (then (i32.const 1)) (else (i32.sub (local.get $page) (i32.const 5))))))))
