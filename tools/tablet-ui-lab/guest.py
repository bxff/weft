"""One disposable process per simulated button press. No tablet APIs."""

import struct
import sys

import wasmtime as wasm


def invoke(data):
    if not 16 < len(data) <= 16 + 4096:
        raise ValueError
    config = wasm.Config()
    config.consume_fuel = True
    config.wasm_threads = False
    config.parallel_compilation = False
    engine = wasm.Engine(config)
    module = wasm.Module(engine, data[16:])
    if module.imports or len(module.exports) != 1:
        raise ValueError
    entry = module.exports[0]
    func = entry.type
    i32 = wasm.ValType.i32()
    if (
        entry.name != "press"
        or not isinstance(func, wasm.FuncType)
        or func.params != [i32] * 4
        or func.results != [i32]
    ):
        raise ValueError
    store = wasm.Store(engine)
    store.set_limits(instances=1, memories=0, tables=0)
    store.set_fuel(10_000)
    press = wasm.Instance(store, module, []).exports(store)["press"]
    return press(store, *struct.unpack("<4i", data[:16]))


if __name__ == "__main__":
    print(invoke(sys.stdin.buffer.read(16 + 4096 + 1)))
