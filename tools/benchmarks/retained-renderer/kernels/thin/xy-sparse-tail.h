// Early exception builder: no coverage, no material arithmetic or sequential length.
// Native Source projection and native branch comparisons; XY literals carry
// resident u/v/t/h by construction, not approximation.
typedef struct {float x,y,r;} XSample;
typedef struct {float lx,ly,rx,ry; uint32_t attr, literal;} XSection;
typedef struct {uint32_t a,b,flip,group;} XQuad;
typedef struct {uint32_t group,slot,phase,start,count;} XRange;
typedef struct {uint32_t attr; float lx,ly,rx,ry;} XLiteral;
typedef struct {uint32_t slot,count,brush,id;} XGroup;
typedef struct {XQuad *q;XRange *e;XLiteral *l;XGroup *g;uint32_t nq,cq,ne,ce,nl,cl,ng,cg,ns,fail,active;
                XSection recent[8];} XOut;
static XOut out;
API uint32_t xy_quads(void){return out.nq;}
API uint32_t xy_ranges(void){return out.ne;}
API uint32_t xy_groups(void){return out.ng;}
API uint32_t xy_slots(void){return out.ns;}
API uint32_t xy_literals(void){return out.nl;}
API uint32_t xy_refused(void){return out.fail;}
static inline void xstart(uint32_t slot,uint32_t phase){
    uint32_t i=out.ne++;out.active=i;
    if(i<out.ce)out.e[i]=(XRange){out.ng-1,slot,phase,out.nq,0};else out.fail=1;
}
static inline void xfinish(void){
    if(out.active<out.ce)out.e[out.active].count=out.nq-out.e[out.active].start;
}
static inline int xeq(XSection a,XSection b){
    uint32_t p[4],q[4];__builtin_memcpy(p,&a,16);__builtin_memcpy(q,&b,16);
    return (p[0]==q[0])&(p[1]==q[1])&(p[2]==q[2])&(p[3]==q[3])&(a.attr==b.attr);
}
static inline uint32_t xencode(XSection s){
    if(!s.literal)return s.attr;
    int max=MIN(out.nl,8);
    for(int i=0;i<max;i++){uint32_t k=out.nl-1-i;if(xeq(s,out.recent[k&7]))return k|0x80000000u;}
    uint32_t k=out.nl++;out.recent[k&7]=s;
    if(k<out.cl)out.l[k]=(XLiteral){s.attr,s.lx,s.ly,s.rx,s.ry};else out.fail=1;
    return k|0x80000000u;
}
static inline void xquad(XSection a,XSection b,int join){
    const uint32_t i=out.nq++,qa=xencode(a),qb=xencode(b);
    const uint32_t flip=join&&madd(b.lx-a.lx,b.rx-a.rx,(b.ly-a.ly)*(b.ry-a.ry))<0;
    if(i<out.cq)out.q[i]=(XQuad){qa,qb,flip,out.ng-1};else out.fail=1;
}
static inline XSection xsec(XSample p,float nx,float ny,uint32_t attr){
    return (XSection){madd(nx,-p.r,p.x),madd(ny,-p.r,p.y),madd(nx,p.r,p.x),madd(ny,p.r,p.y),attr,0};
}
static inline float xhead(XSample p,XSection a){return (float)js_atan2(a.ly-p.y,a.lx-p.x);}
static inline XSection xturn(XSample s,float near,float far,int right,XSection e){
    e.lx=madd(s.r,(float)js_cos(near),s.x);e.ly=madd(s.r,(float)js_sin(near),s.y);
    e.rx=madd(s.r*right,(float)js_cos(far),s.x);e.ry=madd(s.r*right,(float)js_sin(far),s.y);
    e.literal=1;return e;
}
static void xcap(XSample s,XSection curr,int start){
    if(s.r<=0)return;
    if(start){float a=curr.lx,b=curr.ly;curr.lx=curr.rx;curr.ly=curr.ry;curr.rx=a;curr.ry=b;curr.literal=1;}
    float a=xhead(s,curr);
    int count=MIN(30,(int)__builtin_ceil((float)(s.r*PI)/PI));if(!count)return;
    int pairs=count<=3?1:count/2;float step=(float)(PI/count),near=a+step,far=(a+(float)PI)-step;
    for(int i=0;i<pairs;i++){XSection next=xturn(s,near,far,1,curr);xquad(curr,next,0);curr=next;near+=step;far-=step;}
}
static inline void xjoin(XSample s,XSection before,XSection after,int brush,uint32_t slot,int tail){
    double ax=(float)(before.lx-s.x),ay=(float)(before.ly-s.y),
           bx=(float)(after.lx-s.x),by=(float)(after.ly-s.y),dot=ax*bx+ay*by;
    if(dot>0&&dot*dot>0.9375*(ax*ax+ay*ay)*(bx*bx+by*by)){
        if(tail)xquad(after,before,1);return;
    }
    float a=xhead(s,before),turn=xhead(s,after)-a;
    if(turn< -PI)turn+=(float)(2*PI);else if(turn>PI)turn-=(float)(2*PI);
    if(ABS(turn)<(brush==PENCIL?(float)(PI/10):PI/10)){if(tail)xquad(after,before,1);return;}
    if(!tail)xstart(slot,0);
    int count=MIN(30,(int)__builtin_ceil(ABS(turn*s.r)/PI));
    const float step=turn/count;
    for(int i=0;i<count;i++){a+=step;XSection next=xturn(s,a,a,-1,before);xquad(before,next,1);before=next;}
    if(!tail)xfinish();
}
static void xmesh(const Point *points,int n,double scale,int rx,int ry,int brush,uint32_t id){
    const uint32_t base=out.ns;out.ns+=n;
    uint32_t g=out.ng++;
    if(out.g){if(g<out.cg)out.g[g]=(XGroup){base,n,brush,id};else out.fail=1;}
    int active=0;
    XSample first={0},prev={0};XSection firstEdge={0},prevEdge={0};
    for(int i=0;i<n;i++){
        const Point *p=points+i;
        XSample v={map(p->x,scale,rx,brush==SOLID),map(p->y,scale,ry,brush==SOLID),
                  madd((float)(p->width*.25),(float)scale,.75f)*.5f};
        if(!i){prev=first=v;continue;}
        const float dx=v.x-prev.x,dy=v.y-prev.y,dist=__builtin_sqrtf(madd(dx,dx,dy*dy));
        if(!dist)continue;
        const uint32_t slot=base+i;
        const float nx=-dy/dist,ny=dx/dist;
        XSection from=xsec(prev,nx,ny,slot*2),to=xsec(v,nx,ny,slot*2+1);
        if(active)xjoin(prev,prevEdge,from,brush,slot,0);
        else{
            firstEdge=from;
            xstart(slot,brush==SOLID?1:0);xcap(prev,from,1);xfinish();
        }
        prev=v;prevEdge=to;active=1;
    }
    if(!active)return;
    xstart(base+n,2);
    if(first.x==prev.x&&first.y==prev.y){
        if(brush==PENCIL){firstEdge.attr=prevEdge.attr;firstEdge.literal=1;}
        xjoin(prev,prevEdge,firstEdge,brush,base+n,1);
    }else xcap(prev,prevEdge,0);
    xfinish();
}
API unsigned xy_exception_frame(const Stroke *strokes,unsigned count,int width,int height,int x,int y,double scale,
              XQuad *q,unsigned qcap,XRange *e,unsigned ecap,XLiteral *l,unsigned lcap,XGroup *g,unsigned gcap){
    out.q=q;out.e=e;out.l=l;out.g=g;
    out.nq=out.ne=out.nl=out.ng=out.ns=out.fail=0;out.cq=qcap;out.ce=ecap;out.cl=lcap;out.cg=gcap;
    for(unsigned i=0;i<count;i++){
        const Stroke *s=strokes+i;const unsigned brush=s->brush&15;
        if((brush!=PENCIL&&brush!=SOLID)||(s->brush&16)){out.fail=1;break;}
        const int lo=(int)__builtin_floor(s->left*scale+x),top=(int)__builtin_floor(s->top*scale+y),
                  r=(int)__builtin_ceil(s->right*scale+x),bottom=(int)__builtin_ceil(s->bottom*scale+y);
        const double margin=s->maxW*scale/8.+2.;
        if(r< -margin||lo>width+margin||bottom< -margin||top>height+margin)continue;
        const int tx0=x+(int)__builtin_floor((MAX(0,lo)-(double)x)/TW)*TW,
                  ty0=y+(int)__builtin_floor((MAX(0,top)-(double)y)/TH)*TH;
        for(int ty=ty0;ty<MIN(height,bottom);ty+=TH)
            for(int tx=tx0;tx<MIN(width,r);tx+=TW)xmesh((const Point*)(uintptr_t)s->offset,s->count,scale,x-tx,y-ty,brush,s->id);
    }
    return out.nq;
}
