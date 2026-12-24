struct SparseLimit { groups:u32,slots:u32,quads:u32,exceptions:u32 };
@group(0) @binding(0) var<storage,read> prefixes:array<u32>;
@group(0) @binding(1) var<storage,read> blocks:array<u32>;
@group(0) @binding(2) var<storage,read> contexts:array<vec4<i32>>;
@group(0) @binding(3) var<uniform> lim:SparseLimit;
@group(0) @binding(4) var<storage,read_write> stage:array<atomic<u32>>;
@group(0) @binding(5) var<storage,read_write> owners:array<atomic<u32>>;
@group(0) @binding(6) var<storage,read_write> ord:array<vec4<u32>>;
// One reservation per native source group instead of per reconstructed quad.
// The source prefix already binds every group to its unmodified canonical
// z order. GPU dispatch may reorder work, never the resolver's q/half/row order.
fn fail(){atomicAdd(&stage[6],1u);}
fn route_brush(ctx:vec4<i32>)->u32{
 if(ctx.x< -810||ctx.y< -1080||(ctx.z!=0&&ctx.z!=2)){return 64u;}
 let a=u32((ctx.x+810)/810);let b=u32((ctx.y+1080)/1080);
 if(a>=6u||b>=6u||b*6u+a>=32u){return 64u;}
 return b*6u+a+select(0u,32u,ctx.z==2);
}
fn get_q(i:u32)->u32{return prefixes[i]+blocks[i/256u];}
@compute @workgroup_size(64)
fn groups_count(@builtin(global_invocation_id) g:vec3<u32>){
 let i=g.x;if(i>=lim.groups){return;}
 let total=atomicLoad(&stage[7]);
 if(i>=arrayLength(&contexts)||i>=arrayLength(&ord)||total>lim.quads){fail();return;}
 let a=get_q(i);var b=total;
 if(i+1u<lim.groups){b=get_q(i+1u);}
 if(b<a||a>total||b>total){fail();ord[i]=vec4(0u);return;}
 let n=b-a;
 if(n==0u){ord[i]=vec4(0u);return;}
 let k=route_brush(contexts[i]);
 if(k>=64u){fail();ord[i]=vec4(0u);return;}
 let at=atomicAdd(&owners[k],n);
 if(at+n>lim.quads){fail();ord[i]=vec4(0u);return;}
 ord[i]=vec4(a,n,k,at);
}
@compute @workgroup_size(64)
fn groups_fill(@builtin(global_invocation_id) g:vec3<u32>){
 let i=g.x;if(i>=lim.groups){return;}
 let it=ord[i];if(it.y==0u){return;}
 let start=321u+atomicLoad(&owners[64u+it.z])+it.w;
 if(start+it.y>arrayLength(&owners)||it.w+it.y>atomicLoad(&owners[it.z])){fail();return;}
 for(var j=0u;j<it.y;j++){atomicStore(&owners[start+j],it.x+j);}
}
