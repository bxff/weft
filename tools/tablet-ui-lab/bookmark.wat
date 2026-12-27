;; Button 0 pins this page. Button 1 returns to the pin (zero means no pin).
(module
  (func (export "press") (param $button i32) (param $page i32)
        (param $count i32) (param $pin i32) (result i32)
    (select (local.get $pin) (local.get $page) (local.get $button))))
