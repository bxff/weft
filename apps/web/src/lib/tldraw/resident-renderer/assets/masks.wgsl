struct Seed {
  first:i32,last:i32,tx:i32,ty:i32,
  lx:f32,rx:f32,dl:f32,dr:f32,
  width:i32,height:i32,id:i32,brush:i32,
  u:f32,v:f32,du:f32,dv:f32,acrossU:f32,acrossV:f32,
  t:f32,h:f32,dt:f32,dh:f32,acrossT:f32,acrossH:f32,ox:i32,oy:i32,
};
struct Covered { l:i32,r:i32,y:i32,id:i32,status:u32,m0:u32,m1:u32,m2:u32,m3:u32,quad:u32,tail:u32 };
struct PackedSeed { seed:Seed,quad:u32,tail:u32,at:u32 };
struct StageMeter { used:atomic<u32>,refusals:atomic<u32>,seeds:atomic<u32>,seedsRefused:atomic<u32> };
@group(0) @binding(0) var<storage,read> seedSlots:array<PackedSeed>;
@group(0) @binding(1) var<storage,read_write> coverage:array<Covered>;
@group(0) @binding(2) var<storage,read> lattice:array<u32>;
@group(0) @binding(3) var<storage,read_write> stage:StageMeter;
@group(0) @binding(4) var<storage,read_write> indirect:array<u32>;
fn perm(x:i32,y:i32)->i32{return i32(lattice[u32((y&255)*256+(x&255))]>>8u);}
fn noise(x:f32,y:f32)->i32 {
 let i=i32(x)-i32(x<0.0);let j=i32(y)-i32(y<0.0);
 let wx=i32((x-f32(i))*255.0);let wy=i32((y-f32(j))*255.0);
 let a=perm(i,j)*(255-wx)+perm(i+1,j)*wx;
 let b=perm(i,j+1)*(255-wx)+perm(i+1,j+1)*wx;
 return (a*(255-wy)+b*wy)>>16;
}

fn mask_rows(s:Seed,offset:u32,quad:u32,ordinal:u32){
  var lx=s.lx;var rx=s.rx;var lu=s.u;var lv=s.v;var lt=s.t;var lh=s.h;
  for(var y=s.first;y<=s.last;y++){
    var span=Covered(0,0,0,0,0u,0u,0u,0u,0u,quad,ordinal+u32(y-s.first));
    let py=y+s.ty;
    if(y>=0 && y<1080 && py>=0 && py<s.height){
      let x0=max(0,i32(lx+0.5));
      let right=rx-0.5;
      let x1=min(min(809,s.width-1-s.tx),select(i32(floor(right)),i32(right),s.brush==2));
      if(x0<=x1 && x1+s.tx>=0 && x0+s.tx<s.width){
        span=Covered(x0+s.tx,x1+s.tx,py,s.id,0u,0u,0u,0u,0u,quad,ordinal+u32(y-s.first));
        if(x1-x0>=16){
          // Native renderer must handle the entire unsupported pose. Never hide part of a span.
          span.status=1u;
        }else{
          let dx=f32(x0)+0.5-lx;
          var u=native_mad(dx,s.acrossU,lu);
          var v=native_mad(dx,s.acrossV,lv);
          var t=0.0;
          var h=0.0;
          if(s.brush!=2){t=native_mad(dx,s.acrossT,lt);h=native_mad(dx,s.acrossH,lh);}
          var words=vec4(0u);
          for(var x=x0;x<=x1;x++){
            var alpha=0u;
            if(s.brush==2){
              let d=abs(v);let clear=u-0.75;
              if(d<=u){
                if(d<clear){alpha=255u;}
                else{
                  let q=native_div_nonnegative(d-clear,u-clear);
                  let inv=native_mad(q,-1.0,1.0);
                  alpha=alpha_from_fraction(inv);
                }
              }
            }else{
              var threshold=t;
              if(h>2.0){
                let distance=native_div_nonnegative(abs(v),h);
                if(distance>1.0){threshold=threshold*0.0;}
                else if(distance>=0.5){
                  let w=(distance-0.5)*2.0;
                  threshold=threshold*native_mad(-w*w,native_mad(-w,2.0,3.0),1.0);
                }
              }
              let bx=(x+s.tx-s.ox)&255;
              let by=(y+s.ty-s.oy)&255;
              let level=i32(lattice[u32(by*256+bx)]&255u);
              if(f32(level+(noise(u,v)>>3))<=threshold){alpha=255u;}
            }
            words[(x-x0)/4]|=alpha<<(8u*u32((x-x0)%4));
            u=u+s.acrossU;v=v+s.acrossV;if(s.brush!=2){t=t+s.acrossT;h=h+s.acrossH;}
          }
          span.m0=words.x;span.m1=words.y;span.m2=words.z;span.m3=words.w;
        }
      }
    }
    if(span.status!=0u||(span.m0|span.m1|span.m2|span.m3)!=0u){
      let at=atomicAdd(&stage.used,1u);
      if(at<arrayLength(&coverage)){coverage[at]=span;}
      else{atomicAdd(&stage.refusals,1u);}
    }
    lx=lx+s.dl;rx=rx+s.dr;lu=lu+s.du;lv=lv+s.dv;if(s.brush!=2){lt=lt+s.dt;lh=lh+s.dh;}
  }
}


@compute @workgroup_size(1)
fn derive_groups(){
 let n=min(arrayLength(&seedSlots),atomicLoad(&stage.seeds));
 indirect[0]=(n+63u)/64u;indirect[1]=1u;indirect[2]=1u;
}
@compute @workgroup_size(64)
fn mask_stage(@builtin(global_invocation_id) i:vec3<u32>){
 if(i.x>=min(arrayLength(&seedSlots),atomicLoad(&stage.seeds))){return;}
 if(atomicLoad(&stage.refusals)!=0u||atomicLoad(&stage.seedsRefused)!=0u){return;}
 let s=seedSlots[i.x];mask_rows(s.seed,s.at,s.quad,s.tail);
}
