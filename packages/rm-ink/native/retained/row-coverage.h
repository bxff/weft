/* Included by ink.c for the editor row-command backend. */
typedef union { uint32_t u[4]; float f[4]; } Word;
static int endsOnly;
static uint32_t *heads,*tails,strokeID,used,capacity;
static Word *pool;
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
        unsigned words=opaque?1:flat?1+(end-from+16)/16:brush==MECHANICAL?4:3;
        unsigned j=used+1;used+=words;
        if(used>capacity)continue;
        uint32_t k=row+bin;
        if(heads[k])pool[tails[k]].u[0]=j;else heads[k]=j;
        tails[k]=j;
        pool[j]=(Word){.u={0,(uint32_t)(flat?from:lo),(uint32_t)(flat?end:hi),id|((uint32_t)opaque<<31)}};
        if(opaque)continue;
        if(flat){
            unsigned char *dst=(unsigned char*)(pool+j+1);
            __builtin_memcpy(dst,alpha,end-from+1);
        }else{
            pool[j+1]=(Word){.f={start.u,start.v,start.t,start.h}};
            pool[j+2]=(Word){.f={step.u,step.v,step.t,step.h}};
            if(words==4)pool[j+3]=(Word){.f={v->radius,v->forceLow,v->forceHigh,0}};
        }
    }
}
