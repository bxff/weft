/* The editor keeps stroke headers and point arrays in persistent WASM memory. */
typedef struct { double left,top,right,bottom, length, maxW;
    uint32_t offset,count,brush,id; } Stroke;
API uint32_t event_band(const Stroke *strokes,unsigned count,int width,int height,int x,int y,double scale,
        uint32_t *first,uint32_t *last,Word *output,unsigned limit,int lo,int hi){
    bandLo=lo;bandHi=hi;
    unsigned total=((width+15)/16)*(hi-lo);
    for(unsigned k=0;k<total;k++)first[k]=0;
    heads=first;tails=last;pool=output;capacity=MIN(limit*4,0x3fffffu);used=1;
    for(unsigned i=0;i<count;i++){
        const Stroke *s=&strokes[i];
        endsOnly=(s->brush&16)!=0;unsigned brush=s->brush&15;
        int pad=brush==HIGHLIGHT||brush==MARKER?2:0;
        int l=(int)__builtin_floor(s->left*scale+x)-pad,t=(int)__builtin_floor(s->top*scale+y)-pad;
        int r=(int)__builtin_ceil(s->right*scale+x)+pad,b=(int)__builtin_ceil(s->bottom*scale+y)+pad;
        double margin=s->maxW*scale/8.+2.;
        if(r< -margin||l>width+margin||b< bandLo-margin||t>bandHi+margin)continue;
        strokeID=s->id;
        paint(0,width,height,x,y,scale,brush,(const Point*)(uintptr_t)s->offset,s->count,s->length,0,1,l,t,r,b,0,0,0);
    }
    unsigned rows=(used+3)/4;
    return used>capacity && rows<=limit ? limit+1 : rows;
}

API uint32_t event_frame(const Stroke *strokes,unsigned count,int width,int height,int x,int y,double scale,uint32_t *first,uint32_t *last,Word *output,unsigned limit){return event_band(strokes,count,width,height,x,y,scale,first,last,output,limit,0,height);}
