@group(0) @binding(0) var<storage,read_write> owned:array<atomic<u32>>;
@group(0) @binding(1) var<storage,read_write> indirect:array<u32>;
@compute @workgroup_size(1)
fn brush_dispatch(){
 let pencil=atomicLoad(&owned[192u+32u]);
 let total=atomicLoad(&owned[320u]);
 indirect[0]=pencil; indirect[1]=1u;indirect[2]=1u;
 indirect[3]=total-pencil;indirect[4]=1u;indirect[5]=1u;
}
