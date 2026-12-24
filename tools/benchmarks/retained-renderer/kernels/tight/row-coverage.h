/* Included by ink.c for the editor row-command backend. */
typedef union { uint32_t u[4]; float f[4]; } Word;
static int endsOnly;
static uint32_t *heads,*tails,strokeID,used,capacity;
static Word *pool;
static inline uint32_t *push(uint32_t k,int l,int r,int bin,uint32_t id,int opaque,unsigned data) {
    unsigned j=used;used+=2+data;if(used>capacity) return 0;
    uint32_t *p=(uint32_t*)pool;
    if(heads[k])p[tails[k]+1]|=j;else heads[k]=j;
    tails[k]=j;
    int lo=l-bin*16,hi=r-bin*16;
    p[j]=id|((uint32_t)opaque<<15)|(((uint32_t)lo&2047)<<16)|(((uint32_t)hi&31)<<27);
    p[j+1]=(uint32_t)(hi>>5)<<22;
    return p+j+2;
}
static inline __attribute__((always_inline)) void emit_span(View *v,int x0,int x1,int y,Vertex start,Vertex step,int brush) {
    int lo=x0+v->tx,hi=x1+v->tx,py=y+v->ty;
    if(lo>hi||hi<0||lo>=v->w||py<bandLo||py>=bandHi)return;
    uint32_t row=(py-bandLo)*((v->w+15)/16),id=strokeID;
    int first=MAX(0,lo)/16,last=hi/16;
    int flat=brush==SOLID||brush==HIGHLIGHT;
    int full=0;
    if(flat){
        int n=hi-lo;
        float ru=start.u+n*step.u,rv=start.v+n*step.v;
        float guard=(ABS(start.u)+ABS(start.v)+n*(ABS(step.u)+ABS(step.v))+1.f)*(n+2)*0x1p-22f;
        full=start.u-ABS(start.v)>.75f+guard&&ru-ABS(rv)>.75f+guard;
    }
    int pos=lo;
    float radius=start.u,distance=start.v;
    for(int bin=first;bin<=last;bin++) {
        int from=MAX(lo,bin*16),end=MIN(hi,bin*16+15);
        unsigned char alpha[16]; unsigned nonzero=0,all=255;
        if(flat&&!full){
            while(pos<from){radius+=step.u;distance+=step.v;pos++;}
            for(int x=from;x<=end;x++){
                float d=ABS(distance),clear=radius-.75f;
                unsigned c=d>radius?0:d<clear?255:(unsigned)((1.f-(d-clear)/(radius-clear))*255.f);
                alpha[x-from]=c;nonzero|=c;all&=c;
                radius+=step.u;distance+=step.v;pos++;
            }
            if(!nonzero)continue;
        }
        int opaque=full||(flat&&all==255);
        unsigned data=opaque?0:flat?(end-from+4)/4:brush==MECHANICAL?11:8;
        uint32_t *out=push(row+bin,flat?from:lo,flat?end:hi,bin,id,opaque,data);
        if(!out||opaque) continue;
        if(flat){
            __builtin_memcpy(out,alpha,end-from+1);
        }else{
            float samples[8]={start.u,start.v,start.t,start.h,step.u,step.v,step.t,step.h};
            __builtin_memcpy(out,samples,32);
            if(brush==MECHANICAL){
                float force[3]={v->radius,v->forceLow,v->forceHigh};
                __builtin_memcpy(out+8,force,12);
            }
        }
    }
}
