@group(0) @binding(0) var<storage,read> stage:array<u32>;
@group(0) @binding(1) var<storage,read> bins:array<u32>;
@group(0) @binding(2) var<storage,read_write> pen:array<u32>;
@compute @workgroup_size(1)
fn seal_direct(){
 let accepted=stage[1]==0u&&stage[3]==0u&&stage[5]==0u&&stage[6]==0u&&bins[2]==0u&&bins[3]==0u;
 pen[arrayLength(&pen)-1u]=u32(accepted);
}
