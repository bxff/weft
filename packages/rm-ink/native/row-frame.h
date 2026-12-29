/* The editor keeps stroke headers and point arrays in persistent WASM memory. */
typedef struct { double left,top,right,bottom, length, maxW;
    uint32_t offset,count,brush,id; } Stroke;
// Match stroke-bounds.ts. The native tile maps its origin with a fused
// double multiply-add and adds the scaled extent only for the far edge.
static inline double tile_origin(double a,double b,double offset){
    double product=a*b;
    if(offset==0.||b==1.)return product+offset;
    double u=a*134217729.,v=b*134217729.;
    double ah=u-(u-a),bh=v-(v-b),al=a-ah,bl=b-bh;
    double productError=((ah*bh-product)+ah*bl+al*bh)+al*bl;
    double sum=product+offset,d=sum-product;
    double sumError=product-(sum-d)+(offset-d);
    return sum+(sumError+productError);
}
static inline int tile_edge(double start,double end,double scale,int size,int far){
    double value=(far?end:start)*scale;
    double seam=__builtin_nearbyint(value/size)*size;
    if(__builtin_fabs(value-seam)<1.){
        if(far)return (int)(seam+__builtin_ceil(tile_origin(start,scale,-seam)+(end-start)*scale));
        return (int)(seam-size+__builtin_floor(tile_origin(start,scale,size-seam)));
    }
    return (int)(far?__builtin_ceil(value):__builtin_floor(value));
}
API uint32_t event_frame(const Stroke *strokes,unsigned count,int width,int height,int x,int y,double scale,
        uint32_t *first,uint32_t *last,Word *output,unsigned limit,int landscape){
    unsigned total=((width+31)/32)*height;
    for(unsigned k=0;k<total;k++)first[k]=0;
    heads=first;tails=last;pool=output;capacity=limit;used=0;
    int tw=landscape?TILE_LONG:TILE_SHORT,th=landscape?TILE_SHORT:TILE_LONG;
    for(unsigned i=0;i<count;i++){
        const Stroke *s=&strokes[i];
        endsOnly=(s->brush&16)!=0;unsigned brush=s->brush&15;
        int l=tile_edge(s->left,s->right,scale,tw,0)+x,t=tile_edge(s->top,s->bottom,scale,th,0)+y;
        int r=tile_edge(s->left,s->right,scale,tw,1)+x,b=tile_edge(s->top,s->bottom,scale,th,1)+y;
        double margin=s->maxW*scale/8.+2.;
        if(r< -margin||l>width+margin||b< -margin||t>height+margin)continue;
        strokeID=s->id;
        paint(0,width,height,x,y,scale,brush,(const Point*)(uintptr_t)s->offset,s->count,s->length,0,1,l,t,r,b,0,0,0,landscape);
    }
    return used;
}
