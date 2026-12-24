// Direct pixel writer for the Paper Pro brush meshes. Coordinates within a stock
// tile and the order of float32 additions are part of the image format here.
#include <stddef.h>
#include <stdint.h>
#define API __attribute__((visibility("default")))
#define PI 3.14159265358979323846
#define TW 810
#define TH 1080
#define FLOOR(x) __builtin_floorf(x)
#define CEIL(x) __builtin_ceilf(x)
#define ABS(x) __builtin_fabsf(x)
#define MIN(a, b) ((a) < (b) ? (a) : (b))
#define MAX(a, b) ((a) > (b) ? (a) : (b))
extern unsigned char __heap_base;
__attribute__((import_module("env"), import_name("atan2"))) extern double js_atan2(double, double);
__attribute__((import_module("env"), import_name("sin"))) extern double js_sin(double);
__attribute__((import_module("env"), import_name("cos"))) extern double js_cos(double);

#ifdef WEFT_ROW_COMMANDS
enum Brush { PENCIL, MARKER, SOLID, PAINTBRUSH, MECHANICAL, HIGHLIGHT, SHADER };
#else
enum Brush { PENCIL, MARKER, SOLID, PAINTBRUSH, MECHANICAL };
#endif
static inline int grain(int brush) {
    return brush == MARKER || brush == PAINTBRUSH;
}
static inline int solid(int brush) {
    return brush == SOLID || brush == MECHANICAL;
}
typedef struct {
    float x, y, u, v, t, h;
} Vertex;
typedef struct {
    Vertex l, r;
} Section;
typedef struct {
    float x, y, r, len, threshold;
} Sample;
typedef struct {
    double x, y, speed, direction, width, pressure;
} Point;
typedef struct {
    uint32_t *pixels, color;
    int w, h, tx, ty, ox, oy;
    double scale;
    int brush, transparent;
    float forceLow, forceHigh, radius;
    uint8_t *alpha;
    unsigned opacity;
    float scale32, grainHalf, grainLength, mechLength;
    double scaleResidual;
} View;
static uint8_t perm[512], paper[256 * 256];

static inline float madd(float a, float b, float c) {
    return (float)((double)a * b + c);
}
API uintptr_t heap(void) {
    return (uintptr_t)&__heap_base;
}
API uintptr_t permutation(void) {
    return (uintptr_t)perm;
}
static inline unsigned lattice(int x, int y) {
    return (perm[perm[y & 255] + (x & 255)] * 65025u) >> 16;
}
API void prepare_paper(void) {
    for (int y = 0; y < 256; y++)
        for (int x = 0; x < 256; x++)
            paper[y * 256 + x] =
                (7 * (2 * lattice(x, y) / 6 + 3 * lattice(3 * x, 3 * y) / 6 + lattice(7 * x, 7 * y) / 6)) >>
                3;
}
static inline unsigned noise(float x, float y) {
    int i = (int)x - (x < 0), j = (int)y - (y < 0);
    unsigned wx = (unsigned)((float)((double)x - i) * 255.0f),
             wy = (unsigned)((float)((double)y - j) * 255.0f);
    unsigned a = perm[j & 255], b = perm[(j + 1) & 255];
    unsigned upper = perm[a + (i & 255)] * (255 - wx) + perm[a + ((i + 1) & 255)] * wx;
    unsigned lower = perm[b + (i & 255)] * (255 - wx) + perm[b + ((i + 1) & 255)] * wx;
    return (upper * (255 - wy) + lower * wy) >> 16;
}
static inline unsigned div255(unsigned a) {
    return (a + ((a + 257) >> 8)) >> 8;
}
#ifdef WEFT_ROW_COMMANDS
static int bandLo, bandHi;
#include "row-coverage.h"
#else
static inline __attribute__((always_inline)) void pixel(View *view, int x, int y, Vertex v, int brush) {
    int px = x + view->tx, py = y + view->ty;
    if ((unsigned)px >= (unsigned)view->w || (unsigned)py >= (unsigned)view->h)
        return;
    uint32_t *p = &view->pixels[py * view->w + px], color = view->color;
    uint32_t dst = view->transparent && *p == 0 ? 0xffffffffu : *p;
    uint32_t encoded = view->transparent && color == 0xffffffffu ? 0 : color;
    uint8_t *alpha = view->alpha ? view->alpha + py * view->w + px : 0;
    if (dst == color && (!alpha || *alpha == 255) && view->opacity == 255 &&
        (!solid(brush) || color == 0xff000000u))
        return;
    if (brush == PENCIL) {
        float threshold = v.t;
        if (v.h > 2) {
            float distance = ABS(v.v) / v.h;
            if (distance > 1)
                threshold *= 0;
            else if (distance >= 0.5f) {
                float t = (distance - 0.5f) * 2;
                threshold *= madd(-t * t, madd(-t, 2, 3), 1);
            }
        }
        int paperx = px - view->ox, papery = py - view->oy;
        int base = paper[(papery & 255) * 256 + (paperx & 255)];
        if (base > threshold)
            return;
        if (base + 31 <= threshold || base + (noise(v.u, v.v) >> 3) <= threshold) {
            *p = encoded;
            if (alpha)
                *alpha = view->opacity;
        }
    } else if (grain(brush)) {
        float ratio = ABS(v.v / v.h);
        float t = (ratio - 0.5f) * 2;
        float coverage = ratio < 0.5f ? v.t : ratio > 1 ? 0 : v.t * (1 - t * t * (3 - 2 * t));
        int base = perm[perm[y & 255] + (x & 255)];
        if ((base >> 2) > coverage)
            return;
        if (((base + 3 * 255) >> 2) <= coverage || !(((base + 3 * noise(v.u, v.v)) >> 2) > coverage)) {
            *p = encoded;
            if (alpha)
                *alpha = view->opacity;
        }
    } else {
        float dist = ABS(v.v), r = brush == MECHANICAL ? view->radius : v.u, clear = r - 0.75f;
        if (dist > r)
            return;
        float ink = 1;
        if (brush == MECHANICAL) {
            float value = noise(v.u, v.v * (1.0f / (float)view->scale)) / 255.0f;
            if (value > view->forceHigh)
                return;
            ink = value < view->forceLow
                      ? 1
                      : 1 - (value - view->forceLow) / (view->forceHigh - view->forceLow);
        }
        unsigned coverage =
            (unsigned)((dist < clear ? ink : ink * (1 - (dist - clear) / (r - clear))) * 255);
        unsigned opacity = coverage * view->opacity / 255;
        if (alpha)
            *alpha = opacity + *alpha * (255 - opacity) / 255;
        if (opacity == 255) {
            *p = encoded;
            return;
        }
        uint32_t out = 0xff000000u;
        for (int k = 0; k < 24; k += 8)
            out |=
                div255((((color >> k) & 255) * coverage / 255) * 255 + ((dst >> k) & 255) * (255 - opacity))
                << k;
        *p = view->transparent && out == 0xffffffffu ? 0 : out;
    }
}
#endif
static inline Vertex grad(Vertex a, Vertex b, float delta) {
    return (Vertex){(b.x - a.x) / delta, 0, (b.u - a.u) / delta, (b.v - a.v) / delta, (b.t - a.t) / delta,
                    (b.h - a.h) / delta};
}
static inline Vertex at(Vertex a, Vertex step, float offset) {
    return (Vertex){madd(offset, step.x, a.x), 0,
                    madd(offset, step.u, a.u), madd(offset, step.v, a.v),
                    madd(offset, step.t, a.t), madd(offset, step.h, a.h)};
}
static inline void advance(Vertex *v, Vertex d) {
    v->x += d.x;
    v->u += d.u;
    v->v += d.v;
    v->t += d.t;
    v->h += d.h;
}
static inline __attribute__((always_inline)) void half(View *view, Vertex start, Vertex end, Vertex anchor,
                                                       Vertex along, int upper, int brush) {
    if (end.y <= start.y)
        return;
    int first = (int)FLOOR(start.y + 0.5f), last = (int)FLOOR(end.y - 0.5f);
    if (brush == PENCIL) {
        first = MAX(0, first);
        last = MIN(TH - 1, last);
    }
    if (first > last || last + view->ty < 0 || first + view->ty >= view->h)
        return;
#ifdef WEFT_ROW_COMMANDS
    // Short stroke triangles often project onto one row without covering a
    // single pixel. Test that exact row with the same slopes and rounding
    // as the general path before interpolating pressure, widths or texture UVs.
    if (first == last) {
        float sx = (end.x - start.x) / (end.y - start.y);
        int ll = upper ? along.x <= sx : along.x >= sx;
        float d = first + 0.5f - anchor.y;
        float lx = madd(d, ll ? along.x : sx, anchor.x);
        float rx = madd(d, ll ? sx : along.x, anchor.x);
        int lo = MAX(0, (int)(lx + 0.5f));
        int hi = solid(brush) ? (int)(rx - 0.5f) : (int)FLOOR(rx - 0.5f);
        if (lo > MIN(MIN(TW - 1, view->w - 1 - view->tx), hi)) return;
    }
#endif
    Vertex shortEdge = grad(start, end, end.y - start.y);
    int longLeft = upper ? along.x <= shortEdge.x : along.x >= shortEdge.x;
    Vertex left = longLeft ? along : shortEdge, right = longLeft ? shortEdge : along;
    float dy = (upper ? last : first) + 0.5f - anchor.y;
    Vertex l = at(anchor, left, dy), r = at(anchor, right, dy);
    Vertex across = r.x == l.x ? (Vertex){0} : grad(l, r, r.x - l.x);
    l = at(anchor, left, first + 0.5f - anchor.y);
    float rx = madd(first + 0.5f - anchor.y, right.x, anchor.x);
    for (int y = first; y <= last; y++) {
        if ((unsigned)y < TH && (unsigned)(y + view->ty) < (unsigned)view->h) {
            int x0 = MAX(0, (int)(l.x + 0.5f));
            int x1 = solid(brush) ? (int)(rx - 0.5f) : (int)FLOOR(rx - 0.5f);
            x1 = MIN(TW - 1, x1);
            x1 = MIN(x1, view->w - 1 - view->tx);
#ifdef WEFT_ROW_COMMANDS
            if (x0 <= x1) {
                Vertex v = at(l, across, x0 + 0.5f - l.x);
                emit_span(view,x0,x1,y,v,across,brush);
            }
#else
            Vertex v = at(l, across, x0 + 0.5f - l.x);
            for (int x = x0; x <= x1; x++) {
                pixel(view, x, y, v, brush);
                advance(&v, across);
            }
#endif
        }
        advance(&l, left);
        rx += right.x;
    }
}
static inline void swap(Vertex *a, Vertex *b) {
    Vertex v = *a;
    *a = *b;
    *b = v;
}
static inline __attribute__((always_inline)) void scan(View *view, Vertex a, Vertex b, Vertex c,
                                                       int brush) {
    if (b.y < a.y)
        swap(&a, &b);
    if (c.y < b.y)
        swap(&b, &c);
    if (b.y < a.y)
        swap(&a, &b);
    if (a.y == c.y)
        return;
#ifdef WEFT_ROW_COMMANDS
    // Both halves reject when the entire triangle contains no scanline center.
    if (FLOOR(a.y + 0.5f) > FLOOR(c.y - 0.5f))
        return;
#endif
    Vertex along = grad(a, c, c.y - a.y);
    half(view, a, b, a, along, 1, brush);
    half(view, b, c, c, along, 0, brush);
}
#ifdef WEFT_ROW_COMMANDS
#include "shader-rows.h"
#endif
static inline float coord(Vertex v, int axis) {
    return axis ? v.y : v.x;
}
static Vertex intersect(Vertex a, Vertex b, int axis, float bound) {
    float t = (bound - coord(a, axis)) / (coord(b, axis) - coord(a, axis));
    Vertex v = {madd(t, b.x - a.x, a.x),
                madd(t, b.y - a.y, a.y),
                madd(t, b.u - a.u, a.u),
                madd(t, b.v - a.v, a.v),
                0,
                0};
    if (axis)
        v.y = bound;
    else
        v.x = bound;
    return v;
}
static inline int inside(Vertex v) {
    return v.x >= 0 && v.x <= TW && v.y >= 0 && v.y <= TH;
}
static Vertex radial(Sample s, float angle, int side, Vertex varying) {
    varying.x = madd(s.r * side, (float)js_cos(angle), s.x);
    varying.y = madd(s.r * side, (float)js_sin(angle), s.y);
    return varying;
}
static float heading(Sample s, Vertex v) {
    return (float)js_atan2(v.y - s.y, v.x - s.x);
}
static inline float map(double p, const View *v, int offset, int precise) {
    if (!precise)
        return (float)(p * v->scale + offset);
    double leading = p * v->scale32, sum = leading + offset, extra = sum - leading;
    return (float)(sum + ((leading - (sum - extra) + (offset - extra)) + p * v->scaleResidual));
}
static void triangle0(View *view, Vertex a, Vertex b, Vertex c) {
    switch (0) {
#ifdef WEFT_ROW_COMMANDS
    case SHADER: shader_triangle(view,a,b,c); break;
    case HIGHLIGHT: scan(view,a,b,c,HIGHLIGHT); break;
#endif
    case PENCIL:
        scan(view, a, b, c, PENCIL);
        break;
    case SOLID:
        scan(view, a, b, c, SOLID);
        break;
    case MECHANICAL:
        scan(view, a, b, c, MECHANICAL);
        break;
    default:
        scan(view, a, b, c, MARKER);
        break;
    }
}


// Solid meshes use the stock clipper's diagonal and blending order at tile edges.
static void clip0(View *view, Vertex a, Vertex b, Vertex c, int stage) {
    if (stage == 4) {
        triangle0(view, a, b, c);
        return;
    }
    int axis = stage / 2, upper = stage & 1;
    float bound = upper ? (axis ? TH : TW) : 0;
    if (coord(b, axis) < coord(a, axis))
        swap(&a, &b);
    if (coord(a, axis) <= coord(c, axis))
        swap(&b, &c);
    else {
        Vertex old = a;
        a = c;
        c = b;
        b = old;
    }
    if (coord(c, axis) <= coord(b, axis))
        swap(&b, &c);
    float x = coord(a, axis), y = coord(b, axis), z = coord(c, axis);
    if ((upper && bound > z) || (!upper && bound < x)) {
        clip0(view, a, b, c, stage + 1);
        return;
    }
    if (upper && bound > y) {
        Vertex ca = intersect(c, a, axis, bound), cb = intersect(c, b, axis, bound);
        if (!axis)
            clip0(view, b, ca, cb, stage + 1);
        clip0(view, a, b, ca, stage + 1);
        if (axis)
            clip0(view, b, ca, cb, stage + 1);
    } else if (upper && bound > x)
        clip0(view, a, intersect(a, c, axis, bound), intersect(a, b, axis, bound), stage + 1);
    else if (!upper && bound < y) {
        Vertex ab = intersect(a, b, axis, bound), ac = intersect(a, c, axis, bound);
        clip0(view, ab, ac, b, stage + 1);
        clip0(view, ac, b, c, stage + 1);
    } else if (!upper && bound < z)
        clip0(view, intersect(c, a, axis, bound), intersect(c, b, axis, bound), c, stage + 1);
}

static inline void emit0(View *v, Vertex a, Vertex b, Vertex c) {
#ifdef WEFT_ROW_COMMANDS
    // A native scan can round onto either neighbouring pixel at a boundary.
    int l=MAX(0,-v->tx)-2,t=MAX(0,-v->ty)-2,r=MIN(TW,v->w-v->tx)+2,end=MIN(TH,v->h-v->ty)+2;
    if((a.x<l&&b.x<l&&c.x<l)||(a.x>r&&b.x>r&&c.x>r)||(a.y<t&&b.y<t&&c.y<t)||(a.y>end&&b.y>end&&c.y>end))return;
#endif
    if (solid(0) && !(inside(a) && inside(b) && inside(c)))
        clip0(v, a, b, c, 0);
    else
        triangle0(v, a, b, c);
}
static void quad0(View *v, Section a, Section b, int join0) {
#ifdef WEFT_ROW_COMMANDS
    // Only fully interior triangles use the plain scan; boundary clipping
    // recomputes float32 vertices and the shader uses a separate edge0 rule.
    if(0!=SHADER && (!solid(0) || (inside(a.l)&&inside(a.r)&&inside(b.l)&&inside(b.r)))) {
        float ly=MIN(MIN(a.l.y,a.r.y),MIN(b.l.y,b.r.y));
        float hy=MAX(MAX(a.l.y,a.r.y),MAX(b.l.y,b.r.y));
        if(FLOOR(ly+.5f)>FLOOR(hy-.5f))return;
    }
#endif
    Vertex ar = a.r, br = b.r;
#ifdef WEFT_ROW_COMMANDS
    if (join0 && 0 == SHADER) {
        const float ax=a.r.x-a.l.x, ay=a.r.y-a.l.y, bx=b.r.x-b.l.x, by=b.r.y-b.l.y;
        if (madd(ax,bx,ay*by)<0) { Vertex tmp=b.l; b.l=b.r; b.r=tmp; br=b.r; }
        join0=0;
    }
#endif
    if (join0 && madd(b.l.x - a.l.x, b.r.x - a.r.x, (b.l.y - a.l.y) * (b.r.y - a.r.y)) < 0) {
        ar = b.r;
        br = a.r;
    }
    emit0(v, a.l, b.l, ar);
    emit0(v, ar, b.l, br);
}
static Vertex edge0(View *v, Sample s, float nx, float ny, int side) {
    float radial = s.r * side, halfWidth;
    Vertex p = {madd(nx, radial, s.x), madd(ny, radial, s.y), 0, 0, s.threshold, 0};
#ifdef WEFT_ROW_COMMANDS
    if (solid(0) || 0==HIGHLIGHT) {
#else
    if (solid(0)) {
#endif
        p.u = 0 == MECHANICAL ? s.len * v->mechLength : s.r;
        p.v = -radial;
    } else if (grain(0)) {
        halfWidth = s.r * v->grainHalf;
        p.u = s.len * v->grainLength;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    } else {
        halfWidth = s.r * 1.5f;
        p.u = s.len * 0.02f;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    }
    return p;
}
static Section section0(View *v, Sample s, float nx, float ny) {
    return (Section){edge0(v, s, nx, ny, -1), edge0(v, s, nx, ny, 1)};
}


static void cap0(View *v, Sample s, Section e, int start) {
    if (s.r <= 0)
        return;
    Section curr = e;
    if (start) {
        curr.l.x = e.r.x;
        curr.l.y = e.r.y;
        curr.r.x = e.l.x;
        curr.r.y = e.l.y;
    }
    float a = heading(s, curr.l);
    int count = MIN(30, (int)__builtin_ceil((float)(s.r * PI) / PI));
#ifdef WEFT_ROW_COMMANDS
    if(0==SHADER)count=MIN(30,(int)__builtin_ceil((s.r*PI)/PI));
#endif
    if (!count)
        return;
    int pairs = count <= 3 ? 1 : count / 2;
    float step = (float)(PI / count), near = a + step, far = (a + (float)PI) - step;
    for (int i = 0; i < pairs; i++) {
        Section next = {radial(s, near, 1, curr.l), radial(s, far, 1, curr.r)};
        quad0(v, curr, next, 0);
        curr = next;
        near += step;
        far -= step;
    }
}
static void join0(View *v, Sample s, Section before, Section after) {
    // A dot product comfortably inside the same shallow-turn sector avoids
    // two atan2 calls. Keep the native angle decision near the sector edge0.
    double ax = (float)(before.l.x - s.x), ay = (float)(before.l.y - s.y);
    double bx = (float)(after.l.x - s.x), by = (float)(after.l.y - s.y);
    double dot = ax * bx + ay * by;
    if (dot > 0 && dot * dot > 0.9375 * (ax * ax + ay * ay) * (bx * bx + by * by)) {
        quad0(v, after, before, 1);
        return;
    }
    float a = heading(s, before.l), turn = heading(s, after.l) - a;
#ifdef WEFT_ROW_COMMANDS
    double wrap = 0==SHADER ? (float)PI : PI;
#else
    const double wrap = PI;
#endif
    if (turn < -wrap)
        turn += (float)(2 * PI);
    else if (turn > wrap)
        turn -= (float)(2 * PI);
#ifdef WEFT_ROW_COMMANDS
    const int floatAngle = 0==SHADER || 0==PENCIL;
#else
    const int floatAngle = 0==PENCIL;
#endif
    if (ABS(turn) < (floatAngle ? (float)(PI / 10) : PI / 10)) {
        quad0(v, after, before, 1);
        return;
    }
    int count = MIN(30, (int)__builtin_ceil(ABS(turn * s.r) / PI));
    float step = turn / count;
    for (int i = 0; i < count; i++) {
        a += step;
        Section next = {radial(s, a, 1, before.l), radial(s, a, -1, before.r)};
#ifdef WEFT_ROW_COMMANDS
        quad0(v, before, next, 0!=SHADER);
#else
        quad0(v, before, next, 1);
#endif
        before = next;
    }
}

static void mesh0(View *v, const Point *points, int count, double length0, int precise) {
    Sample first = {0}, prev = {0};
    Section firstEdge = {0}, prevEdge = {0};
    int active = 0;
    float length = (float)length0 * (float)v->scale;
    for (int i = 0; i < count; i++) {
        const Point *p = points + i;
        // Marker and Paintbrush apply the camera translation before subtracting
        // the tile origin. Preserve that order at float32 rounding boundaries.
#ifdef WEFT_ROW_COMMANDS
        float x = (grain(0)||0==HIGHLIGHT) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = (grain(0)||0==HIGHLIGHT) ? (float)((p->y * v->scale + v->oy) - v->ty)
#else
        float x = grain(0) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = grain(0) ? (float)((p->y * v->scale + v->oy) - v->ty)
#endif
                                  : map(p->y, v, v->oy - v->ty, precise);
        Sample s = {x, y, 0, length, 0};
        float w = (float)(p->width * 0.25);
        s.r = (grain(0) ? w * (float)v->scale : madd(w, (float)v->scale, 0.75f)) * 0.5f;
        if (0 == PENCIL)
            s.threshold = madd((float)(p->pressure / 255), 165, 35);
        if (0 == MARKER) {
            float speed = (float)(p->speed * 0.25), t = (speed - 3) / 97;
            s.threshold = speed < 3 ? 255 : speed > 100 ? 153 : (1 - (t * t * (3 - 2 * t)) * 0.4f) * 255;
        }
        if (0 == PAINTBRUSH || 0 == MECHANICAL) {
            float speed = (float)(p->speed * 0.25), pressure = (float)(p->pressure / 255);
            float t = pressure / 0.7f;
            float force = pressure <= 0.7f ? t * t * madd(-2, t, 3) : 1;
            float bt = (speed - 5) / 25;
            float smooth = bt * bt * madd(-2, bt, 3);
            if (0 == MECHANICAL) {
                force = pressure <= 0.7f ? madd(force, 0.5f, 0.5f) : 1;
                float bright = speed < 5 ? 255 : speed > 30 ? 205 : madd(-50, smooth, 255);
                float center = (int)(force * bright) / 255.0f;
                v->forceLow = center - 0.1f;
                v->forceHigh = center + 0.1f;
                v->radius = s.r;
            } else {
                float wt = (speed - 5) / 45;
                float factor = speed < 5    ? 1
                               : speed > 50 ? 0.7f
                                            : madd(-0.3f, wt * wt * madd(-2, wt, 3), 1);
                s.r = (w * (float)v->scale * factor) * 0.5f;
                s.threshold = force * (speed < 5 ? 255 : speed > 30 ? 120 : madd(-135, smooth, 255));
            }
        }
#ifdef WEFT_ROW_COMMANDS
        if(0==SHADER){
            float speed=(float)(p->speed*.25),factor=1.f;
            if(speed>10.f)factor=.8f;
            else if(speed>=2.f){
                float t=(speed-2.f)*.125f;
                factor=madd(madd(-(t*t),madd(-t,2.f,3.f),1.f),.2f,.8f);
            }
            v->opacity=(unsigned)(255.f*MIN(1.f,madd((float)(p->pressure/255.),.3f,factor)));
        }
#endif
        if (!i) {
            first = prev = s;
            continue;
        }
        float dx = s.x - prev.x, dy = s.y - prev.y, dist = __builtin_sqrtf(madd(dx, dx, dy * dy));
        if (!dist)
            continue;
        length += dist;
        s.len = length;
        float nx = -dy / dist, ny = dx / dist;
        Section from = section0(v, prev, nx, ny), to = section0(v, s, nx, ny);
#ifdef WEFT_ROW_COMMANDS
        if (active) {
            if(0==HIGHLIGHT)quad0(v,prevEdge,from,1);else if(!0)join0(v, prev, prevEdge, from);
        }
        else {
            firstEdge = from;
            if (!0&&!solid(0)&&0!=HIGHLIGHT)
                cap0(v, prev, from, 1);
        }
        double dw=(p->width-points[i-1].width)/8.;
        double pageDx=p->x-points[i-1].x, pageDy=p->y-points[i-1].y;
        if(!0 || (0==MARKER && dw*dw>pageDx*pageDx+pageDy*pageDy))quad0(v, from, to, 0);
#else
        if (active)
            join0(v, prev, prevEdge, from);
        else {
            firstEdge = from;
            if (!solid(0))
                cap0(v, prev, from, 1);
        }
        quad0(v, from, to, 0);
#endif
        if (!active && solid(0))
            cap0(v, prev, from, 1);
        prev = s;
        prevEdge = to;
        active = 1;
    }
#ifdef WEFT_ROW_COMMANDS
    if (active && !0 && 0!=HIGHLIGHT) {
#else
    if (active) {
#endif
#ifdef WEFT_ROW_COMMANDS
        if(0==SHADER){cap0(v,prev,prevEdge,0);return;}
#endif
        if (!grain(0) && first.x == prev.x && first.y == prev.y) {
            if (0 == PENCIL) {
                Vertex l = prevEdge.l, r = prevEdge.r;
                l.x = firstEdge.l.x;
                l.y = firstEdge.l.y;
                r.x = firstEdge.r.x;
                r.y = firstEdge.r.y;
                firstEdge = (Section){l, r};
            }
            join0(v, prev, prevEdge, firstEdge);
        } else
            cap0(v, prev, prevEdge, 0);
    }
}
static void triangle1(View *view, Vertex a, Vertex b, Vertex c) {
    switch (1) {
#ifdef WEFT_ROW_COMMANDS
    case SHADER: shader_triangle(view,a,b,c); break;
    case HIGHLIGHT: scan(view,a,b,c,HIGHLIGHT); break;
#endif
    case PENCIL:
        scan(view, a, b, c, PENCIL);
        break;
    case SOLID:
        scan(view, a, b, c, SOLID);
        break;
    case MECHANICAL:
        scan(view, a, b, c, MECHANICAL);
        break;
    default:
        scan(view, a, b, c, MARKER);
        break;
    }
}


// Solid meshes use the stock clipper's diagonal and blending order at tile edges.
static void clip1(View *view, Vertex a, Vertex b, Vertex c, int stage) {
    if (stage == 4) {
        triangle1(view, a, b, c);
        return;
    }
    int axis = stage / 2, upper = stage & 1;
    float bound = upper ? (axis ? TH : TW) : 0;
    if (coord(b, axis) < coord(a, axis))
        swap(&a, &b);
    if (coord(a, axis) <= coord(c, axis))
        swap(&b, &c);
    else {
        Vertex old = a;
        a = c;
        c = b;
        b = old;
    }
    if (coord(c, axis) <= coord(b, axis))
        swap(&b, &c);
    float x = coord(a, axis), y = coord(b, axis), z = coord(c, axis);
    if ((upper && bound > z) || (!upper && bound < x)) {
        clip1(view, a, b, c, stage + 1);
        return;
    }
    if (upper && bound > y) {
        Vertex ca = intersect(c, a, axis, bound), cb = intersect(c, b, axis, bound);
        if (!axis)
            clip1(view, b, ca, cb, stage + 1);
        clip1(view, a, b, ca, stage + 1);
        if (axis)
            clip1(view, b, ca, cb, stage + 1);
    } else if (upper && bound > x)
        clip1(view, a, intersect(a, c, axis, bound), intersect(a, b, axis, bound), stage + 1);
    else if (!upper && bound < y) {
        Vertex ab = intersect(a, b, axis, bound), ac = intersect(a, c, axis, bound);
        clip1(view, ab, ac, b, stage + 1);
        clip1(view, ac, b, c, stage + 1);
    } else if (!upper && bound < z)
        clip1(view, intersect(c, a, axis, bound), intersect(c, b, axis, bound), c, stage + 1);
}

static inline void emit1(View *v, Vertex a, Vertex b, Vertex c) {
#ifdef WEFT_ROW_COMMANDS
    // A native scan can round onto either neighbouring pixel at a boundary.
    int l=MAX(0,-v->tx)-2,t=MAX(0,-v->ty)-2,r=MIN(TW,v->w-v->tx)+2,end=MIN(TH,v->h-v->ty)+2;
    if((a.x<l&&b.x<l&&c.x<l)||(a.x>r&&b.x>r&&c.x>r)||(a.y<t&&b.y<t&&c.y<t)||(a.y>end&&b.y>end&&c.y>end))return;
#endif
    if (solid(1) && !(inside(a) && inside(b) && inside(c)))
        clip1(v, a, b, c, 0);
    else
        triangle1(v, a, b, c);
}
static void quad1(View *v, Section a, Section b, int join1) {
#ifdef WEFT_ROW_COMMANDS
    // Only fully interior triangles use the plain scan; boundary clipping
    // recomputes float32 vertices and the shader uses a separate edge1 rule.
    if(1!=SHADER && (!solid(1) || (inside(a.l)&&inside(a.r)&&inside(b.l)&&inside(b.r)))) {
        float ly=MIN(MIN(a.l.y,a.r.y),MIN(b.l.y,b.r.y));
        float hy=MAX(MAX(a.l.y,a.r.y),MAX(b.l.y,b.r.y));
        if(FLOOR(ly+.5f)>FLOOR(hy-.5f))return;
    }
#endif
    Vertex ar = a.r, br = b.r;
#ifdef WEFT_ROW_COMMANDS
    if (join1 && 1 == SHADER) {
        const float ax=a.r.x-a.l.x, ay=a.r.y-a.l.y, bx=b.r.x-b.l.x, by=b.r.y-b.l.y;
        if (madd(ax,bx,ay*by)<0) { Vertex tmp=b.l; b.l=b.r; b.r=tmp; br=b.r; }
        join1=0;
    }
#endif
    if (join1 && madd(b.l.x - a.l.x, b.r.x - a.r.x, (b.l.y - a.l.y) * (b.r.y - a.r.y)) < 0) {
        ar = b.r;
        br = a.r;
    }
    emit1(v, a.l, b.l, ar);
    emit1(v, ar, b.l, br);
}
static Vertex edge1(View *v, Sample s, float nx, float ny, int side) {
    float radial = s.r * side, halfWidth;
    Vertex p = {madd(nx, radial, s.x), madd(ny, radial, s.y), 0, 0, s.threshold, 0};
#ifdef WEFT_ROW_COMMANDS
    if (solid(1) || 1==HIGHLIGHT) {
#else
    if (solid(1)) {
#endif
        p.u = 1 == MECHANICAL ? s.len * v->mechLength : s.r;
        p.v = -radial;
    } else if (grain(1)) {
        halfWidth = s.r * v->grainHalf;
        p.u = s.len * v->grainLength;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    } else {
        halfWidth = s.r * 1.5f;
        p.u = s.len * 0.02f;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    }
    return p;
}
static Section section1(View *v, Sample s, float nx, float ny) {
    return (Section){edge1(v, s, nx, ny, -1), edge1(v, s, nx, ny, 1)};
}


static void cap1(View *v, Sample s, Section e, int start) {
    if (s.r <= 0)
        return;
    Section curr = e;
    if (start) {
        curr.l.x = e.r.x;
        curr.l.y = e.r.y;
        curr.r.x = e.l.x;
        curr.r.y = e.l.y;
    }
    float a = heading(s, curr.l);
    int count = MIN(30, (int)__builtin_ceil((float)(s.r * PI) / PI));
#ifdef WEFT_ROW_COMMANDS
    if(1==SHADER)count=MIN(30,(int)__builtin_ceil((s.r*PI)/PI));
#endif
    if (!count)
        return;
    int pairs = count <= 3 ? 1 : count / 2;
    float step = (float)(PI / count), near = a + step, far = (a + (float)PI) - step;
    for (int i = 0; i < pairs; i++) {
        Section next = {radial(s, near, 1, curr.l), radial(s, far, 1, curr.r)};
        quad1(v, curr, next, 0);
        curr = next;
        near += step;
        far -= step;
    }
}
static void join1(View *v, Sample s, Section before, Section after) {
    // A dot product comfortably inside the same shallow-turn sector avoids
    // two atan2 calls. Keep the native angle decision near the sector edge1.
    double ax = (float)(before.l.x - s.x), ay = (float)(before.l.y - s.y);
    double bx = (float)(after.l.x - s.x), by = (float)(after.l.y - s.y);
    double dot = ax * bx + ay * by;
    if (dot > 0 && dot * dot > 0.9375 * (ax * ax + ay * ay) * (bx * bx + by * by)) {
        quad1(v, after, before, 1);
        return;
    }
    float a = heading(s, before.l), turn = heading(s, after.l) - a;
#ifdef WEFT_ROW_COMMANDS
    double wrap = 1==SHADER ? (float)PI : PI;
#else
    const double wrap = PI;
#endif
    if (turn < -wrap)
        turn += (float)(2 * PI);
    else if (turn > wrap)
        turn -= (float)(2 * PI);
#ifdef WEFT_ROW_COMMANDS
    const int floatAngle = 1==SHADER || 1==PENCIL;
#else
    const int floatAngle = 1==PENCIL;
#endif
    if (ABS(turn) < (floatAngle ? (float)(PI / 10) : PI / 10)) {
        quad1(v, after, before, 1);
        return;
    }
    int count = MIN(30, (int)__builtin_ceil(ABS(turn * s.r) / PI));
    float step = turn / count;
    for (int i = 0; i < count; i++) {
        a += step;
        Section next = {radial(s, a, 1, before.l), radial(s, a, -1, before.r)};
#ifdef WEFT_ROW_COMMANDS
        quad1(v, before, next, 1!=SHADER);
#else
        quad1(v, before, next, 1);
#endif
        before = next;
    }
}

static void mesh1(View *v, const Point *points, int count, double length0, int precise) {
    Sample first = {0}, prev = {0};
    Section firstEdge = {0}, prevEdge = {0};
    int active = 0;
    float length = (float)length0 * (float)v->scale;
    for (int i = 0; i < count; i++) {
        const Point *p = points + i;
        // Marker and Paintbrush apply the camera translation before subtracting
        // the tile origin. Preserve that order at float32 rounding boundaries.
#ifdef WEFT_ROW_COMMANDS
        float x = (grain(1)||1==HIGHLIGHT) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = (grain(1)||1==HIGHLIGHT) ? (float)((p->y * v->scale + v->oy) - v->ty)
#else
        float x = grain(1) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = grain(1) ? (float)((p->y * v->scale + v->oy) - v->ty)
#endif
                                  : map(p->y, v, v->oy - v->ty, precise);
        Sample s = {x, y, 0, length, 0};
        float w = (float)(p->width * 0.25);
        s.r = (grain(1) ? w * (float)v->scale : madd(w, (float)v->scale, 0.75f)) * 0.5f;
        if (1 == PENCIL)
            s.threshold = madd((float)(p->pressure / 255), 165, 35);
        if (1 == MARKER) {
            float speed = (float)(p->speed * 0.25), t = (speed - 3) / 97;
            s.threshold = speed < 3 ? 255 : speed > 100 ? 153 : (1 - (t * t * (3 - 2 * t)) * 0.4f) * 255;
        }
        if (1 == PAINTBRUSH || 1 == MECHANICAL) {
            float speed = (float)(p->speed * 0.25), pressure = (float)(p->pressure / 255);
            float t = pressure / 0.7f;
            float force = pressure <= 0.7f ? t * t * madd(-2, t, 3) : 1;
            float bt = (speed - 5) / 25;
            float smooth = bt * bt * madd(-2, bt, 3);
            if (1 == MECHANICAL) {
                force = pressure <= 0.7f ? madd(force, 0.5f, 0.5f) : 1;
                float bright = speed < 5 ? 255 : speed > 30 ? 205 : madd(-50, smooth, 255);
                float center = (int)(force * bright) / 255.0f;
                v->forceLow = center - 0.1f;
                v->forceHigh = center + 0.1f;
                v->radius = s.r;
            } else {
                float wt = (speed - 5) / 45;
                float factor = speed < 5    ? 1
                               : speed > 50 ? 0.7f
                                            : madd(-0.3f, wt * wt * madd(-2, wt, 3), 1);
                s.r = (w * (float)v->scale * factor) * 0.5f;
                s.threshold = force * (speed < 5 ? 255 : speed > 30 ? 120 : madd(-135, smooth, 255));
            }
        }
#ifdef WEFT_ROW_COMMANDS
        if(1==SHADER){
            float speed=(float)(p->speed*.25),factor=1.f;
            if(speed>10.f)factor=.8f;
            else if(speed>=2.f){
                float t=(speed-2.f)*.125f;
                factor=madd(madd(-(t*t),madd(-t,2.f,3.f),1.f),.2f,.8f);
            }
            v->opacity=(unsigned)(255.f*MIN(1.f,madd((float)(p->pressure/255.),.3f,factor)));
        }
#endif
        if (!i) {
            first = prev = s;
            continue;
        }
        float dx = s.x - prev.x, dy = s.y - prev.y, dist = __builtin_sqrtf(madd(dx, dx, dy * dy));
        if (!dist)
            continue;
        length += dist;
        s.len = length;
        float nx = -dy / dist, ny = dx / dist;
        Section from = section1(v, prev, nx, ny), to = section1(v, s, nx, ny);
#ifdef WEFT_ROW_COMMANDS
        if (active) {
            if(1==HIGHLIGHT)quad1(v,prevEdge,from,1);else if(!endsOnly)join1(v, prev, prevEdge, from);
        }
        else {
            firstEdge = from;
            if (!endsOnly&&!solid(1)&&1!=HIGHLIGHT)
                cap1(v, prev, from, 1);
        }
        double dw=(p->width-points[i-1].width)/8.;
        double pageDx=p->x-points[i-1].x, pageDy=p->y-points[i-1].y;
        if(!endsOnly || (1==MARKER && dw*dw>pageDx*pageDx+pageDy*pageDy))quad1(v, from, to, 0);
#else
        if (active)
            join1(v, prev, prevEdge, from);
        else {
            firstEdge = from;
            if (!solid(1))
                cap1(v, prev, from, 1);
        }
        quad1(v, from, to, 0);
#endif
        if (!active && solid(1))
            cap1(v, prev, from, 1);
        prev = s;
        prevEdge = to;
        active = 1;
    }
#ifdef WEFT_ROW_COMMANDS
    if (active && !endsOnly && 1!=HIGHLIGHT) {
#else
    if (active) {
#endif
#ifdef WEFT_ROW_COMMANDS
        if(1==SHADER){cap1(v,prev,prevEdge,0);return;}
#endif
        if (!grain(1) && first.x == prev.x && first.y == prev.y) {
            if (1 == PENCIL) {
                Vertex l = prevEdge.l, r = prevEdge.r;
                l.x = firstEdge.l.x;
                l.y = firstEdge.l.y;
                r.x = firstEdge.r.x;
                r.y = firstEdge.r.y;
                firstEdge = (Section){l, r};
            }
            join1(v, prev, prevEdge, firstEdge);
        } else
            cap1(v, prev, prevEdge, 0);
    }
}
static void triangle2(View *view, Vertex a, Vertex b, Vertex c) {
    switch (2) {
#ifdef WEFT_ROW_COMMANDS
    case SHADER: shader_triangle(view,a,b,c); break;
    case HIGHLIGHT: scan(view,a,b,c,HIGHLIGHT); break;
#endif
    case PENCIL:
        scan(view, a, b, c, PENCIL);
        break;
    case SOLID:
        scan(view, a, b, c, SOLID);
        break;
    case MECHANICAL:
        scan(view, a, b, c, MECHANICAL);
        break;
    default:
        scan(view, a, b, c, MARKER);
        break;
    }
}


// Solid meshes use the stock clipper's diagonal and blending order at tile edges.
static void clip2(View *view, Vertex a, Vertex b, Vertex c, int stage) {
    if (stage == 4) {
        triangle2(view, a, b, c);
        return;
    }
    int axis = stage / 2, upper = stage & 1;
    float bound = upper ? (axis ? TH : TW) : 0;
    if (coord(b, axis) < coord(a, axis))
        swap(&a, &b);
    if (coord(a, axis) <= coord(c, axis))
        swap(&b, &c);
    else {
        Vertex old = a;
        a = c;
        c = b;
        b = old;
    }
    if (coord(c, axis) <= coord(b, axis))
        swap(&b, &c);
    float x = coord(a, axis), y = coord(b, axis), z = coord(c, axis);
    if ((upper && bound > z) || (!upper && bound < x)) {
        clip2(view, a, b, c, stage + 1);
        return;
    }
    if (upper && bound > y) {
        Vertex ca = intersect(c, a, axis, bound), cb = intersect(c, b, axis, bound);
        if (!axis)
            clip2(view, b, ca, cb, stage + 1);
        clip2(view, a, b, ca, stage + 1);
        if (axis)
            clip2(view, b, ca, cb, stage + 1);
    } else if (upper && bound > x)
        clip2(view, a, intersect(a, c, axis, bound), intersect(a, b, axis, bound), stage + 1);
    else if (!upper && bound < y) {
        Vertex ab = intersect(a, b, axis, bound), ac = intersect(a, c, axis, bound);
        clip2(view, ab, ac, b, stage + 1);
        clip2(view, ac, b, c, stage + 1);
    } else if (!upper && bound < z)
        clip2(view, intersect(c, a, axis, bound), intersect(c, b, axis, bound), c, stage + 1);
}

static inline void emit2(View *v, Vertex a, Vertex b, Vertex c) {
#ifdef WEFT_ROW_COMMANDS
    // A native scan can round onto either neighbouring pixel at a boundary.
    int l=MAX(0,-v->tx)-2,t=MAX(0,-v->ty)-2,r=MIN(TW,v->w-v->tx)+2,end=MIN(TH,v->h-v->ty)+2;
    if((a.x<l&&b.x<l&&c.x<l)||(a.x>r&&b.x>r&&c.x>r)||(a.y<t&&b.y<t&&c.y<t)||(a.y>end&&b.y>end&&c.y>end))return;
#endif
    if (solid(2) && !(inside(a) && inside(b) && inside(c)))
        clip2(v, a, b, c, 0);
    else
        triangle2(v, a, b, c);
}
static void quad2(View *v, Section a, Section b, int join2) {
#ifdef WEFT_ROW_COMMANDS
    // Only fully interior triangles use the plain scan; boundary clipping
    // recomputes float32 vertices and the shader uses a separate edge2 rule.
    if(2!=SHADER && (!solid(2) || (inside(a.l)&&inside(a.r)&&inside(b.l)&&inside(b.r)))) {
        float ly=MIN(MIN(a.l.y,a.r.y),MIN(b.l.y,b.r.y));
        float hy=MAX(MAX(a.l.y,a.r.y),MAX(b.l.y,b.r.y));
        if(FLOOR(ly+.5f)>FLOOR(hy-.5f))return;
    }
#endif
    Vertex ar = a.r, br = b.r;
#ifdef WEFT_ROW_COMMANDS
    if (join2 && 2 == SHADER) {
        const float ax=a.r.x-a.l.x, ay=a.r.y-a.l.y, bx=b.r.x-b.l.x, by=b.r.y-b.l.y;
        if (madd(ax,bx,ay*by)<0) { Vertex tmp=b.l; b.l=b.r; b.r=tmp; br=b.r; }
        join2=0;
    }
#endif
    if (join2 && madd(b.l.x - a.l.x, b.r.x - a.r.x, (b.l.y - a.l.y) * (b.r.y - a.r.y)) < 0) {
        ar = b.r;
        br = a.r;
    }
    emit2(v, a.l, b.l, ar);
    emit2(v, ar, b.l, br);
}
static Vertex edge2(View *v, Sample s, float nx, float ny, int side) {
    float radial = s.r * side, halfWidth;
    Vertex p = {madd(nx, radial, s.x), madd(ny, radial, s.y), 0, 0, s.threshold, 0};
#ifdef WEFT_ROW_COMMANDS
    if (solid(2) || 2==HIGHLIGHT) {
#else
    if (solid(2)) {
#endif
        p.u = 2 == MECHANICAL ? s.len * v->mechLength : s.r;
        p.v = -radial;
    } else if (grain(2)) {
        halfWidth = s.r * v->grainHalf;
        p.u = s.len * v->grainLength;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    } else {
        halfWidth = s.r * 1.5f;
        p.u = s.len * 0.02f;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    }
    return p;
}
static Section section2(View *v, Sample s, float nx, float ny) {
    return (Section){edge2(v, s, nx, ny, -1), edge2(v, s, nx, ny, 1)};
}


static void cap2(View *v, Sample s, Section e, int start) {
    if (s.r <= 0)
        return;
    Section curr = e;
    if (start) {
        curr.l.x = e.r.x;
        curr.l.y = e.r.y;
        curr.r.x = e.l.x;
        curr.r.y = e.l.y;
    }
    float a = heading(s, curr.l);
    int count = MIN(30, (int)__builtin_ceil((float)(s.r * PI) / PI));
#ifdef WEFT_ROW_COMMANDS
    if(2==SHADER)count=MIN(30,(int)__builtin_ceil((s.r*PI)/PI));
#endif
    if (!count)
        return;
    int pairs = count <= 3 ? 1 : count / 2;
    float step = (float)(PI / count), near = a + step, far = (a + (float)PI) - step;
    for (int i = 0; i < pairs; i++) {
        Section next = {radial(s, near, 1, curr.l), radial(s, far, 1, curr.r)};
        quad2(v, curr, next, 0);
        curr = next;
        near += step;
        far -= step;
    }
}
static void join2(View *v, Sample s, Section before, Section after) {
    // A dot product comfortably inside the same shallow-turn sector avoids
    // two atan2 calls. Keep the native angle decision near the sector edge2.
    double ax = (float)(before.l.x - s.x), ay = (float)(before.l.y - s.y);
    double bx = (float)(after.l.x - s.x), by = (float)(after.l.y - s.y);
    double dot = ax * bx + ay * by;
    if (dot > 0 && dot * dot > 0.9375 * (ax * ax + ay * ay) * (bx * bx + by * by)) {
        quad2(v, after, before, 1);
        return;
    }
    float a = heading(s, before.l), turn = heading(s, after.l) - a;
#ifdef WEFT_ROW_COMMANDS
    double wrap = 2==SHADER ? (float)PI : PI;
#else
    const double wrap = PI;
#endif
    if (turn < -wrap)
        turn += (float)(2 * PI);
    else if (turn > wrap)
        turn -= (float)(2 * PI);
#ifdef WEFT_ROW_COMMANDS
    const int floatAngle = 2==SHADER || 2==PENCIL;
#else
    const int floatAngle = 2==PENCIL;
#endif
    if (ABS(turn) < (floatAngle ? (float)(PI / 10) : PI / 10)) {
        quad2(v, after, before, 1);
        return;
    }
    int count = MIN(30, (int)__builtin_ceil(ABS(turn * s.r) / PI));
    float step = turn / count;
    for (int i = 0; i < count; i++) {
        a += step;
        Section next = {radial(s, a, 1, before.l), radial(s, a, -1, before.r)};
#ifdef WEFT_ROW_COMMANDS
        quad2(v, before, next, 2!=SHADER);
#else
        quad2(v, before, next, 1);
#endif
        before = next;
    }
}

static void mesh2(View *v, const Point *points, int count, double length0, int precise) {
    Sample first = {0}, prev = {0};
    Section firstEdge = {0}, prevEdge = {0};
    int active = 0;
    float length = (float)length0 * (float)v->scale;
    for (int i = 0; i < count; i++) {
        const Point *p = points + i;
        // Marker and Paintbrush apply the camera translation before subtracting
        // the tile origin. Preserve that order at float32 rounding boundaries.
#ifdef WEFT_ROW_COMMANDS
        float x = (grain(2)||2==HIGHLIGHT) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = (grain(2)||2==HIGHLIGHT) ? (float)((p->y * v->scale + v->oy) - v->ty)
#else
        float x = grain(2) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = grain(2) ? (float)((p->y * v->scale + v->oy) - v->ty)
#endif
                                  : map(p->y, v, v->oy - v->ty, precise);
        Sample s = {x, y, 0, length, 0};
        float w = (float)(p->width * 0.25);
        s.r = (grain(2) ? w * (float)v->scale : madd(w, (float)v->scale, 0.75f)) * 0.5f;
        if (2 == PENCIL)
            s.threshold = madd((float)(p->pressure / 255), 165, 35);
        if (2 == MARKER) {
            float speed = (float)(p->speed * 0.25), t = (speed - 3) / 97;
            s.threshold = speed < 3 ? 255 : speed > 100 ? 153 : (1 - (t * t * (3 - 2 * t)) * 0.4f) * 255;
        }
        if (2 == PAINTBRUSH || 2 == MECHANICAL) {
            float speed = (float)(p->speed * 0.25), pressure = (float)(p->pressure / 255);
            float t = pressure / 0.7f;
            float force = pressure <= 0.7f ? t * t * madd(-2, t, 3) : 1;
            float bt = (speed - 5) / 25;
            float smooth = bt * bt * madd(-2, bt, 3);
            if (2 == MECHANICAL) {
                force = pressure <= 0.7f ? madd(force, 0.5f, 0.5f) : 1;
                float bright = speed < 5 ? 255 : speed > 30 ? 205 : madd(-50, smooth, 255);
                float center = (int)(force * bright) / 255.0f;
                v->forceLow = center - 0.1f;
                v->forceHigh = center + 0.1f;
                v->radius = s.r;
            } else {
                float wt = (speed - 5) / 45;
                float factor = speed < 5    ? 1
                               : speed > 50 ? 0.7f
                                            : madd(-0.3f, wt * wt * madd(-2, wt, 3), 1);
                s.r = (w * (float)v->scale * factor) * 0.5f;
                s.threshold = force * (speed < 5 ? 255 : speed > 30 ? 120 : madd(-135, smooth, 255));
            }
        }
#ifdef WEFT_ROW_COMMANDS
        if(2==SHADER){
            float speed=(float)(p->speed*.25),factor=1.f;
            if(speed>10.f)factor=.8f;
            else if(speed>=2.f){
                float t=(speed-2.f)*.125f;
                factor=madd(madd(-(t*t),madd(-t,2.f,3.f),1.f),.2f,.8f);
            }
            v->opacity=(unsigned)(255.f*MIN(1.f,madd((float)(p->pressure/255.),.3f,factor)));
        }
#endif
        if (!i) {
            first = prev = s;
            continue;
        }
        float dx = s.x - prev.x, dy = s.y - prev.y, dist = __builtin_sqrtf(madd(dx, dx, dy * dy));
        if (!dist)
            continue;
        length += dist;
        s.len = length;
        float nx = -dy / dist, ny = dx / dist;
        Section from = section2(v, prev, nx, ny), to = section2(v, s, nx, ny);
#ifdef WEFT_ROW_COMMANDS
        if (active) {
            if(2==HIGHLIGHT)quad2(v,prevEdge,from,1);else if(!0)join2(v, prev, prevEdge, from);
        }
        else {
            firstEdge = from;
            if (!0&&!solid(2)&&2!=HIGHLIGHT)
                cap2(v, prev, from, 1);
        }
        double dw=(p->width-points[i-1].width)/8.;
        double pageDx=p->x-points[i-1].x, pageDy=p->y-points[i-1].y;
        if(!0 || (2==MARKER && dw*dw>pageDx*pageDx+pageDy*pageDy))quad2(v, from, to, 0);
#else
        if (active)
            join2(v, prev, prevEdge, from);
        else {
            firstEdge = from;
            if (!solid(2))
                cap2(v, prev, from, 1);
        }
        quad2(v, from, to, 0);
#endif
        if (!active && solid(2))
            cap2(v, prev, from, 1);
        prev = s;
        prevEdge = to;
        active = 1;
    }
#ifdef WEFT_ROW_COMMANDS
    if (active && !0 && 2!=HIGHLIGHT) {
#else
    if (active) {
#endif
#ifdef WEFT_ROW_COMMANDS
        if(2==SHADER){cap2(v,prev,prevEdge,0);return;}
#endif
        if (!grain(2) && first.x == prev.x && first.y == prev.y) {
            if (2 == PENCIL) {
                Vertex l = prevEdge.l, r = prevEdge.r;
                l.x = firstEdge.l.x;
                l.y = firstEdge.l.y;
                r.x = firstEdge.r.x;
                r.y = firstEdge.r.y;
                firstEdge = (Section){l, r};
            }
            join2(v, prev, prevEdge, firstEdge);
        } else
            cap2(v, prev, prevEdge, 0);
    }
}
static void triangle3(View *view, Vertex a, Vertex b, Vertex c) {
    switch (3) {
#ifdef WEFT_ROW_COMMANDS
    case SHADER: shader_triangle(view,a,b,c); break;
    case HIGHLIGHT: scan(view,a,b,c,HIGHLIGHT); break;
#endif
    case PENCIL:
        scan(view, a, b, c, PENCIL);
        break;
    case SOLID:
        scan(view, a, b, c, SOLID);
        break;
    case MECHANICAL:
        scan(view, a, b, c, MECHANICAL);
        break;
    default:
        scan(view, a, b, c, MARKER);
        break;
    }
}


// Solid meshes use the stock clipper's diagonal and blending order at tile edges.
static void clip3(View *view, Vertex a, Vertex b, Vertex c, int stage) {
    if (stage == 4) {
        triangle3(view, a, b, c);
        return;
    }
    int axis = stage / 2, upper = stage & 1;
    float bound = upper ? (axis ? TH : TW) : 0;
    if (coord(b, axis) < coord(a, axis))
        swap(&a, &b);
    if (coord(a, axis) <= coord(c, axis))
        swap(&b, &c);
    else {
        Vertex old = a;
        a = c;
        c = b;
        b = old;
    }
    if (coord(c, axis) <= coord(b, axis))
        swap(&b, &c);
    float x = coord(a, axis), y = coord(b, axis), z = coord(c, axis);
    if ((upper && bound > z) || (!upper && bound < x)) {
        clip3(view, a, b, c, stage + 1);
        return;
    }
    if (upper && bound > y) {
        Vertex ca = intersect(c, a, axis, bound), cb = intersect(c, b, axis, bound);
        if (!axis)
            clip3(view, b, ca, cb, stage + 1);
        clip3(view, a, b, ca, stage + 1);
        if (axis)
            clip3(view, b, ca, cb, stage + 1);
    } else if (upper && bound > x)
        clip3(view, a, intersect(a, c, axis, bound), intersect(a, b, axis, bound), stage + 1);
    else if (!upper && bound < y) {
        Vertex ab = intersect(a, b, axis, bound), ac = intersect(a, c, axis, bound);
        clip3(view, ab, ac, b, stage + 1);
        clip3(view, ac, b, c, stage + 1);
    } else if (!upper && bound < z)
        clip3(view, intersect(c, a, axis, bound), intersect(c, b, axis, bound), c, stage + 1);
}

static inline void emit3(View *v, Vertex a, Vertex b, Vertex c) {
#ifdef WEFT_ROW_COMMANDS
    // A native scan can round onto either neighbouring pixel at a boundary.
    int l=MAX(0,-v->tx)-2,t=MAX(0,-v->ty)-2,r=MIN(TW,v->w-v->tx)+2,end=MIN(TH,v->h-v->ty)+2;
    if((a.x<l&&b.x<l&&c.x<l)||(a.x>r&&b.x>r&&c.x>r)||(a.y<t&&b.y<t&&c.y<t)||(a.y>end&&b.y>end&&c.y>end))return;
#endif
    if (solid(3) && !(inside(a) && inside(b) && inside(c)))
        clip3(v, a, b, c, 0);
    else
        triangle3(v, a, b, c);
}
static void quad3(View *v, Section a, Section b, int join3) {
#ifdef WEFT_ROW_COMMANDS
    // Only fully interior triangles use the plain scan; boundary clipping
    // recomputes float32 vertices and the shader uses a separate edge3 rule.
    if(3!=SHADER && (!solid(3) || (inside(a.l)&&inside(a.r)&&inside(b.l)&&inside(b.r)))) {
        float ly=MIN(MIN(a.l.y,a.r.y),MIN(b.l.y,b.r.y));
        float hy=MAX(MAX(a.l.y,a.r.y),MAX(b.l.y,b.r.y));
        if(FLOOR(ly+.5f)>FLOOR(hy-.5f))return;
    }
#endif
    Vertex ar = a.r, br = b.r;
#ifdef WEFT_ROW_COMMANDS
    if (join3 && 3 == SHADER) {
        const float ax=a.r.x-a.l.x, ay=a.r.y-a.l.y, bx=b.r.x-b.l.x, by=b.r.y-b.l.y;
        if (madd(ax,bx,ay*by)<0) { Vertex tmp=b.l; b.l=b.r; b.r=tmp; br=b.r; }
        join3=0;
    }
#endif
    if (join3 && madd(b.l.x - a.l.x, b.r.x - a.r.x, (b.l.y - a.l.y) * (b.r.y - a.r.y)) < 0) {
        ar = b.r;
        br = a.r;
    }
    emit3(v, a.l, b.l, ar);
    emit3(v, ar, b.l, br);
}
static Vertex edge3(View *v, Sample s, float nx, float ny, int side) {
    float radial = s.r * side, halfWidth;
    Vertex p = {madd(nx, radial, s.x), madd(ny, radial, s.y), 0, 0, s.threshold, 0};
#ifdef WEFT_ROW_COMMANDS
    if (solid(3) || 3==HIGHLIGHT) {
#else
    if (solid(3)) {
#endif
        p.u = 3 == MECHANICAL ? s.len * v->mechLength : s.r;
        p.v = -radial;
    } else if (grain(3)) {
        halfWidth = s.r * v->grainHalf;
        p.u = s.len * v->grainLength;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    } else {
        halfWidth = s.r * 1.5f;
        p.u = s.len * 0.02f;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    }
    return p;
}
static Section section3(View *v, Sample s, float nx, float ny) {
    return (Section){edge3(v, s, nx, ny, -1), edge3(v, s, nx, ny, 1)};
}


static void cap3(View *v, Sample s, Section e, int start) {
    if (s.r <= 0)
        return;
    Section curr = e;
    if (start) {
        curr.l.x = e.r.x;
        curr.l.y = e.r.y;
        curr.r.x = e.l.x;
        curr.r.y = e.l.y;
    }
    float a = heading(s, curr.l);
    int count = MIN(30, (int)__builtin_ceil((float)(s.r * PI) / PI));
#ifdef WEFT_ROW_COMMANDS
    if(3==SHADER)count=MIN(30,(int)__builtin_ceil((s.r*PI)/PI));
#endif
    if (!count)
        return;
    int pairs = count <= 3 ? 1 : count / 2;
    float step = (float)(PI / count), near = a + step, far = (a + (float)PI) - step;
    for (int i = 0; i < pairs; i++) {
        Section next = {radial(s, near, 1, curr.l), radial(s, far, 1, curr.r)};
        quad3(v, curr, next, 0);
        curr = next;
        near += step;
        far -= step;
    }
}
static void join3(View *v, Sample s, Section before, Section after) {
    // A dot product comfortably inside the same shallow-turn sector avoids
    // two atan2 calls. Keep the native angle decision near the sector edge3.
    double ax = (float)(before.l.x - s.x), ay = (float)(before.l.y - s.y);
    double bx = (float)(after.l.x - s.x), by = (float)(after.l.y - s.y);
    double dot = ax * bx + ay * by;
    if (dot > 0 && dot * dot > 0.9375 * (ax * ax + ay * ay) * (bx * bx + by * by)) {
        quad3(v, after, before, 1);
        return;
    }
    float a = heading(s, before.l), turn = heading(s, after.l) - a;
#ifdef WEFT_ROW_COMMANDS
    double wrap = 3==SHADER ? (float)PI : PI;
#else
    const double wrap = PI;
#endif
    if (turn < -wrap)
        turn += (float)(2 * PI);
    else if (turn > wrap)
        turn -= (float)(2 * PI);
#ifdef WEFT_ROW_COMMANDS
    const int floatAngle = 3==SHADER || 3==PENCIL;
#else
    const int floatAngle = 3==PENCIL;
#endif
    if (ABS(turn) < (floatAngle ? (float)(PI / 10) : PI / 10)) {
        quad3(v, after, before, 1);
        return;
    }
    int count = MIN(30, (int)__builtin_ceil(ABS(turn * s.r) / PI));
    float step = turn / count;
    for (int i = 0; i < count; i++) {
        a += step;
        Section next = {radial(s, a, 1, before.l), radial(s, a, -1, before.r)};
#ifdef WEFT_ROW_COMMANDS
        quad3(v, before, next, 3!=SHADER);
#else
        quad3(v, before, next, 1);
#endif
        before = next;
    }
}

static void mesh3(View *v, const Point *points, int count, double length0, int precise) {
    Sample first = {0}, prev = {0};
    Section firstEdge = {0}, prevEdge = {0};
    int active = 0;
    float length = (float)length0 * (float)v->scale;
    for (int i = 0; i < count; i++) {
        const Point *p = points + i;
        // Marker and Paintbrush apply the camera translation before subtracting
        // the tile origin. Preserve that order at float32 rounding boundaries.
#ifdef WEFT_ROW_COMMANDS
        float x = (grain(3)||3==HIGHLIGHT) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = (grain(3)||3==HIGHLIGHT) ? (float)((p->y * v->scale + v->oy) - v->ty)
#else
        float x = grain(3) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = grain(3) ? (float)((p->y * v->scale + v->oy) - v->ty)
#endif
                                  : map(p->y, v, v->oy - v->ty, precise);
        Sample s = {x, y, 0, length, 0};
        float w = (float)(p->width * 0.25);
        s.r = (grain(3) ? w * (float)v->scale : madd(w, (float)v->scale, 0.75f)) * 0.5f;
        if (3 == PENCIL)
            s.threshold = madd((float)(p->pressure / 255), 165, 35);
        if (3 == MARKER) {
            float speed = (float)(p->speed * 0.25), t = (speed - 3) / 97;
            s.threshold = speed < 3 ? 255 : speed > 100 ? 153 : (1 - (t * t * (3 - 2 * t)) * 0.4f) * 255;
        }
        if (3 == PAINTBRUSH || 3 == MECHANICAL) {
            float speed = (float)(p->speed * 0.25), pressure = (float)(p->pressure / 255);
            float t = pressure / 0.7f;
            float force = pressure <= 0.7f ? t * t * madd(-2, t, 3) : 1;
            float bt = (speed - 5) / 25;
            float smooth = bt * bt * madd(-2, bt, 3);
            if (3 == MECHANICAL) {
                force = pressure <= 0.7f ? madd(force, 0.5f, 0.5f) : 1;
                float bright = speed < 5 ? 255 : speed > 30 ? 205 : madd(-50, smooth, 255);
                float center = (int)(force * bright) / 255.0f;
                v->forceLow = center - 0.1f;
                v->forceHigh = center + 0.1f;
                v->radius = s.r;
            } else {
                float wt = (speed - 5) / 45;
                float factor = speed < 5    ? 1
                               : speed > 50 ? 0.7f
                                            : madd(-0.3f, wt * wt * madd(-2, wt, 3), 1);
                s.r = (w * (float)v->scale * factor) * 0.5f;
                s.threshold = force * (speed < 5 ? 255 : speed > 30 ? 120 : madd(-135, smooth, 255));
            }
        }
#ifdef WEFT_ROW_COMMANDS
        if(3==SHADER){
            float speed=(float)(p->speed*.25),factor=1.f;
            if(speed>10.f)factor=.8f;
            else if(speed>=2.f){
                float t=(speed-2.f)*.125f;
                factor=madd(madd(-(t*t),madd(-t,2.f,3.f),1.f),.2f,.8f);
            }
            v->opacity=(unsigned)(255.f*MIN(1.f,madd((float)(p->pressure/255.),.3f,factor)));
        }
#endif
        if (!i) {
            first = prev = s;
            continue;
        }
        float dx = s.x - prev.x, dy = s.y - prev.y, dist = __builtin_sqrtf(madd(dx, dx, dy * dy));
        if (!dist)
            continue;
        length += dist;
        s.len = length;
        float nx = -dy / dist, ny = dx / dist;
        Section from = section3(v, prev, nx, ny), to = section3(v, s, nx, ny);
#ifdef WEFT_ROW_COMMANDS
        if (active) {
            if(3==HIGHLIGHT)quad3(v,prevEdge,from,1);else if(!0)join3(v, prev, prevEdge, from);
        }
        else {
            firstEdge = from;
            if (!0&&!solid(3)&&3!=HIGHLIGHT)
                cap3(v, prev, from, 1);
        }
        double dw=(p->width-points[i-1].width)/8.;
        double pageDx=p->x-points[i-1].x, pageDy=p->y-points[i-1].y;
        if(!0 || (3==MARKER && dw*dw>pageDx*pageDx+pageDy*pageDy))quad3(v, from, to, 0);
#else
        if (active)
            join3(v, prev, prevEdge, from);
        else {
            firstEdge = from;
            if (!solid(3))
                cap3(v, prev, from, 1);
        }
        quad3(v, from, to, 0);
#endif
        if (!active && solid(3))
            cap3(v, prev, from, 1);
        prev = s;
        prevEdge = to;
        active = 1;
    }
#ifdef WEFT_ROW_COMMANDS
    if (active && !0 && 3!=HIGHLIGHT) {
#else
    if (active) {
#endif
#ifdef WEFT_ROW_COMMANDS
        if(3==SHADER){cap3(v,prev,prevEdge,0);return;}
#endif
        if (!grain(3) && first.x == prev.x && first.y == prev.y) {
            if (3 == PENCIL) {
                Vertex l = prevEdge.l, r = prevEdge.r;
                l.x = firstEdge.l.x;
                l.y = firstEdge.l.y;
                r.x = firstEdge.r.x;
                r.y = firstEdge.r.y;
                firstEdge = (Section){l, r};
            }
            join3(v, prev, prevEdge, firstEdge);
        } else
            cap3(v, prev, prevEdge, 0);
    }
}
static void triangle4(View *view, Vertex a, Vertex b, Vertex c) {
    switch (4) {
#ifdef WEFT_ROW_COMMANDS
    case SHADER: shader_triangle(view,a,b,c); break;
    case HIGHLIGHT: scan(view,a,b,c,HIGHLIGHT); break;
#endif
    case PENCIL:
        scan(view, a, b, c, PENCIL);
        break;
    case SOLID:
        scan(view, a, b, c, SOLID);
        break;
    case MECHANICAL:
        scan(view, a, b, c, MECHANICAL);
        break;
    default:
        scan(view, a, b, c, MARKER);
        break;
    }
}


// Solid meshes use the stock clipper's diagonal and blending order at tile edges.
static void clip4(View *view, Vertex a, Vertex b, Vertex c, int stage) {
    if (stage == 4) {
        triangle4(view, a, b, c);
        return;
    }
    int axis = stage / 2, upper = stage & 1;
    float bound = upper ? (axis ? TH : TW) : 0;
    if (coord(b, axis) < coord(a, axis))
        swap(&a, &b);
    if (coord(a, axis) <= coord(c, axis))
        swap(&b, &c);
    else {
        Vertex old = a;
        a = c;
        c = b;
        b = old;
    }
    if (coord(c, axis) <= coord(b, axis))
        swap(&b, &c);
    float x = coord(a, axis), y = coord(b, axis), z = coord(c, axis);
    if ((upper && bound > z) || (!upper && bound < x)) {
        clip4(view, a, b, c, stage + 1);
        return;
    }
    if (upper && bound > y) {
        Vertex ca = intersect(c, a, axis, bound), cb = intersect(c, b, axis, bound);
        if (!axis)
            clip4(view, b, ca, cb, stage + 1);
        clip4(view, a, b, ca, stage + 1);
        if (axis)
            clip4(view, b, ca, cb, stage + 1);
    } else if (upper && bound > x)
        clip4(view, a, intersect(a, c, axis, bound), intersect(a, b, axis, bound), stage + 1);
    else if (!upper && bound < y) {
        Vertex ab = intersect(a, b, axis, bound), ac = intersect(a, c, axis, bound);
        clip4(view, ab, ac, b, stage + 1);
        clip4(view, ac, b, c, stage + 1);
    } else if (!upper && bound < z)
        clip4(view, intersect(c, a, axis, bound), intersect(c, b, axis, bound), c, stage + 1);
}

static inline void emit4(View *v, Vertex a, Vertex b, Vertex c) {
#ifdef WEFT_ROW_COMMANDS
    // A native scan can round onto either neighbouring pixel at a boundary.
    int l=MAX(0,-v->tx)-2,t=MAX(0,-v->ty)-2,r=MIN(TW,v->w-v->tx)+2,end=MIN(TH,v->h-v->ty)+2;
    if((a.x<l&&b.x<l&&c.x<l)||(a.x>r&&b.x>r&&c.x>r)||(a.y<t&&b.y<t&&c.y<t)||(a.y>end&&b.y>end&&c.y>end))return;
#endif
    if (solid(4) && !(inside(a) && inside(b) && inside(c)))
        clip4(v, a, b, c, 0);
    else
        triangle4(v, a, b, c);
}
static void quad4(View *v, Section a, Section b, int join4) {
#ifdef WEFT_ROW_COMMANDS
    // Only fully interior triangles use the plain scan; boundary clipping
    // recomputes float32 vertices and the shader uses a separate edge4 rule.
    if(4!=SHADER && (!solid(4) || (inside(a.l)&&inside(a.r)&&inside(b.l)&&inside(b.r)))) {
        float ly=MIN(MIN(a.l.y,a.r.y),MIN(b.l.y,b.r.y));
        float hy=MAX(MAX(a.l.y,a.r.y),MAX(b.l.y,b.r.y));
        if(FLOOR(ly+.5f)>FLOOR(hy-.5f))return;
    }
#endif
    Vertex ar = a.r, br = b.r;
#ifdef WEFT_ROW_COMMANDS
    if (join4 && 4 == SHADER) {
        const float ax=a.r.x-a.l.x, ay=a.r.y-a.l.y, bx=b.r.x-b.l.x, by=b.r.y-b.l.y;
        if (madd(ax,bx,ay*by)<0) { Vertex tmp=b.l; b.l=b.r; b.r=tmp; br=b.r; }
        join4=0;
    }
#endif
    if (join4 && madd(b.l.x - a.l.x, b.r.x - a.r.x, (b.l.y - a.l.y) * (b.r.y - a.r.y)) < 0) {
        ar = b.r;
        br = a.r;
    }
    emit4(v, a.l, b.l, ar);
    emit4(v, ar, b.l, br);
}
static Vertex edge4(View *v, Sample s, float nx, float ny, int side) {
    float radial = s.r * side, halfWidth;
    Vertex p = {madd(nx, radial, s.x), madd(ny, radial, s.y), 0, 0, s.threshold, 0};
#ifdef WEFT_ROW_COMMANDS
    if (solid(4) || 4==HIGHLIGHT) {
#else
    if (solid(4)) {
#endif
        p.u = 4 == MECHANICAL ? s.len * v->mechLength : s.r;
        p.v = -radial;
    } else if (grain(4)) {
        halfWidth = s.r * v->grainHalf;
        p.u = s.len * v->grainLength;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    } else {
        halfWidth = s.r * 1.5f;
        p.u = s.len * 0.02f;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    }
    return p;
}
static Section section4(View *v, Sample s, float nx, float ny) {
    return (Section){edge4(v, s, nx, ny, -1), edge4(v, s, nx, ny, 1)};
}


static void cap4(View *v, Sample s, Section e, int start) {
    if (s.r <= 0)
        return;
    Section curr = e;
    if (start) {
        curr.l.x = e.r.x;
        curr.l.y = e.r.y;
        curr.r.x = e.l.x;
        curr.r.y = e.l.y;
    }
    float a = heading(s, curr.l);
    int count = MIN(30, (int)__builtin_ceil((float)(s.r * PI) / PI));
#ifdef WEFT_ROW_COMMANDS
    if(4==SHADER)count=MIN(30,(int)__builtin_ceil((s.r*PI)/PI));
#endif
    if (!count)
        return;
    int pairs = count <= 3 ? 1 : count / 2;
    float step = (float)(PI / count), near = a + step, far = (a + (float)PI) - step;
    for (int i = 0; i < pairs; i++) {
        Section next = {radial(s, near, 1, curr.l), radial(s, far, 1, curr.r)};
        quad4(v, curr, next, 0);
        curr = next;
        near += step;
        far -= step;
    }
}
static void join4(View *v, Sample s, Section before, Section after) {
    // A dot product comfortably inside the same shallow-turn sector avoids
    // two atan2 calls. Keep the native angle decision near the sector edge4.
    double ax = (float)(before.l.x - s.x), ay = (float)(before.l.y - s.y);
    double bx = (float)(after.l.x - s.x), by = (float)(after.l.y - s.y);
    double dot = ax * bx + ay * by;
    if (dot > 0 && dot * dot > 0.9375 * (ax * ax + ay * ay) * (bx * bx + by * by)) {
        quad4(v, after, before, 1);
        return;
    }
    float a = heading(s, before.l), turn = heading(s, after.l) - a;
#ifdef WEFT_ROW_COMMANDS
    double wrap = 4==SHADER ? (float)PI : PI;
#else
    const double wrap = PI;
#endif
    if (turn < -wrap)
        turn += (float)(2 * PI);
    else if (turn > wrap)
        turn -= (float)(2 * PI);
#ifdef WEFT_ROW_COMMANDS
    const int floatAngle = 4==SHADER || 4==PENCIL;
#else
    const int floatAngle = 4==PENCIL;
#endif
    if (ABS(turn) < (floatAngle ? (float)(PI / 10) : PI / 10)) {
        quad4(v, after, before, 1);
        return;
    }
    int count = MIN(30, (int)__builtin_ceil(ABS(turn * s.r) / PI));
    float step = turn / count;
    for (int i = 0; i < count; i++) {
        a += step;
        Section next = {radial(s, a, 1, before.l), radial(s, a, -1, before.r)};
#ifdef WEFT_ROW_COMMANDS
        quad4(v, before, next, 4!=SHADER);
#else
        quad4(v, before, next, 1);
#endif
        before = next;
    }
}

static void mesh4(View *v, const Point *points, int count, double length0, int precise) {
    Sample first = {0}, prev = {0};
    Section firstEdge = {0}, prevEdge = {0};
    int active = 0;
    float length = (float)length0 * (float)v->scale;
    for (int i = 0; i < count; i++) {
        const Point *p = points + i;
        // Marker and Paintbrush apply the camera translation before subtracting
        // the tile origin. Preserve that order at float32 rounding boundaries.
#ifdef WEFT_ROW_COMMANDS
        float x = (grain(4)||4==HIGHLIGHT) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = (grain(4)||4==HIGHLIGHT) ? (float)((p->y * v->scale + v->oy) - v->ty)
#else
        float x = grain(4) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = grain(4) ? (float)((p->y * v->scale + v->oy) - v->ty)
#endif
                                  : map(p->y, v, v->oy - v->ty, precise);
        Sample s = {x, y, 0, length, 0};
        float w = (float)(p->width * 0.25);
        s.r = (grain(4) ? w * (float)v->scale : madd(w, (float)v->scale, 0.75f)) * 0.5f;
        if (4 == PENCIL)
            s.threshold = madd((float)(p->pressure / 255), 165, 35);
        if (4 == MARKER) {
            float speed = (float)(p->speed * 0.25), t = (speed - 3) / 97;
            s.threshold = speed < 3 ? 255 : speed > 100 ? 153 : (1 - (t * t * (3 - 2 * t)) * 0.4f) * 255;
        }
        if (4 == PAINTBRUSH || 4 == MECHANICAL) {
            float speed = (float)(p->speed * 0.25), pressure = (float)(p->pressure / 255);
            float t = pressure / 0.7f;
            float force = pressure <= 0.7f ? t * t * madd(-2, t, 3) : 1;
            float bt = (speed - 5) / 25;
            float smooth = bt * bt * madd(-2, bt, 3);
            if (4 == MECHANICAL) {
                force = pressure <= 0.7f ? madd(force, 0.5f, 0.5f) : 1;
                float bright = speed < 5 ? 255 : speed > 30 ? 205 : madd(-50, smooth, 255);
                float center = (int)(force * bright) / 255.0f;
                v->forceLow = center - 0.1f;
                v->forceHigh = center + 0.1f;
                v->radius = s.r;
            } else {
                float wt = (speed - 5) / 45;
                float factor = speed < 5    ? 1
                               : speed > 50 ? 0.7f
                                            : madd(-0.3f, wt * wt * madd(-2, wt, 3), 1);
                s.r = (w * (float)v->scale * factor) * 0.5f;
                s.threshold = force * (speed < 5 ? 255 : speed > 30 ? 120 : madd(-135, smooth, 255));
            }
        }
#ifdef WEFT_ROW_COMMANDS
        if(4==SHADER){
            float speed=(float)(p->speed*.25),factor=1.f;
            if(speed>10.f)factor=.8f;
            else if(speed>=2.f){
                float t=(speed-2.f)*.125f;
                factor=madd(madd(-(t*t),madd(-t,2.f,3.f),1.f),.2f,.8f);
            }
            v->opacity=(unsigned)(255.f*MIN(1.f,madd((float)(p->pressure/255.),.3f,factor)));
        }
#endif
        if (!i) {
            first = prev = s;
            continue;
        }
        float dx = s.x - prev.x, dy = s.y - prev.y, dist = __builtin_sqrtf(madd(dx, dx, dy * dy));
        if (!dist)
            continue;
        length += dist;
        s.len = length;
        float nx = -dy / dist, ny = dx / dist;
        Section from = section4(v, prev, nx, ny), to = section4(v, s, nx, ny);
#ifdef WEFT_ROW_COMMANDS
        if (active) {
            if(4==HIGHLIGHT)quad4(v,prevEdge,from,1);else if(!0)join4(v, prev, prevEdge, from);
        }
        else {
            firstEdge = from;
            if (!0&&!solid(4)&&4!=HIGHLIGHT)
                cap4(v, prev, from, 1);
        }
        double dw=(p->width-points[i-1].width)/8.;
        double pageDx=p->x-points[i-1].x, pageDy=p->y-points[i-1].y;
        if(!0 || (4==MARKER && dw*dw>pageDx*pageDx+pageDy*pageDy))quad4(v, from, to, 0);
#else
        if (active)
            join4(v, prev, prevEdge, from);
        else {
            firstEdge = from;
            if (!solid(4))
                cap4(v, prev, from, 1);
        }
        quad4(v, from, to, 0);
#endif
        if (!active && solid(4))
            cap4(v, prev, from, 1);
        prev = s;
        prevEdge = to;
        active = 1;
    }
#ifdef WEFT_ROW_COMMANDS
    if (active && !0 && 4!=HIGHLIGHT) {
#else
    if (active) {
#endif
#ifdef WEFT_ROW_COMMANDS
        if(4==SHADER){cap4(v,prev,prevEdge,0);return;}
#endif
        if (!grain(4) && first.x == prev.x && first.y == prev.y) {
            if (4 == PENCIL) {
                Vertex l = prevEdge.l, r = prevEdge.r;
                l.x = firstEdge.l.x;
                l.y = firstEdge.l.y;
                r.x = firstEdge.r.x;
                r.y = firstEdge.r.y;
                firstEdge = (Section){l, r};
            }
            join4(v, prev, prevEdge, firstEdge);
        } else
            cap4(v, prev, prevEdge, 0);
    }
}
static void triangle5(View *view, Vertex a, Vertex b, Vertex c) {
    switch (5) {
#ifdef WEFT_ROW_COMMANDS
    case SHADER: shader_triangle(view,a,b,c); break;
    case HIGHLIGHT: scan(view,a,b,c,HIGHLIGHT); break;
#endif
    case PENCIL:
        scan(view, a, b, c, PENCIL);
        break;
    case SOLID:
        scan(view, a, b, c, SOLID);
        break;
    case MECHANICAL:
        scan(view, a, b, c, MECHANICAL);
        break;
    default:
        scan(view, a, b, c, MARKER);
        break;
    }
}


// Solid meshes use the stock clipper's diagonal and blending order at tile edges.
static void clip5(View *view, Vertex a, Vertex b, Vertex c, int stage) {
    if (stage == 4) {
        triangle5(view, a, b, c);
        return;
    }
    int axis = stage / 2, upper = stage & 1;
    float bound = upper ? (axis ? TH : TW) : 0;
    if (coord(b, axis) < coord(a, axis))
        swap(&a, &b);
    if (coord(a, axis) <= coord(c, axis))
        swap(&b, &c);
    else {
        Vertex old = a;
        a = c;
        c = b;
        b = old;
    }
    if (coord(c, axis) <= coord(b, axis))
        swap(&b, &c);
    float x = coord(a, axis), y = coord(b, axis), z = coord(c, axis);
    if ((upper && bound > z) || (!upper && bound < x)) {
        clip5(view, a, b, c, stage + 1);
        return;
    }
    if (upper && bound > y) {
        Vertex ca = intersect(c, a, axis, bound), cb = intersect(c, b, axis, bound);
        if (!axis)
            clip5(view, b, ca, cb, stage + 1);
        clip5(view, a, b, ca, stage + 1);
        if (axis)
            clip5(view, b, ca, cb, stage + 1);
    } else if (upper && bound > x)
        clip5(view, a, intersect(a, c, axis, bound), intersect(a, b, axis, bound), stage + 1);
    else if (!upper && bound < y) {
        Vertex ab = intersect(a, b, axis, bound), ac = intersect(a, c, axis, bound);
        clip5(view, ab, ac, b, stage + 1);
        clip5(view, ac, b, c, stage + 1);
    } else if (!upper && bound < z)
        clip5(view, intersect(c, a, axis, bound), intersect(c, b, axis, bound), c, stage + 1);
}

static inline void emit5(View *v, Vertex a, Vertex b, Vertex c) {
#ifdef WEFT_ROW_COMMANDS
    // A native scan can round onto either neighbouring pixel at a boundary.
    int l=MAX(0,-v->tx)-2,t=MAX(0,-v->ty)-2,r=MIN(TW,v->w-v->tx)+2,end=MIN(TH,v->h-v->ty)+2;
    if((a.x<l&&b.x<l&&c.x<l)||(a.x>r&&b.x>r&&c.x>r)||(a.y<t&&b.y<t&&c.y<t)||(a.y>end&&b.y>end&&c.y>end))return;
#endif
    if (solid(5) && !(inside(a) && inside(b) && inside(c)))
        clip5(v, a, b, c, 0);
    else
        triangle5(v, a, b, c);
}
static void quad5(View *v, Section a, Section b, int join5) {
#ifdef WEFT_ROW_COMMANDS
    // Only fully interior triangles use the plain scan; boundary clipping
    // recomputes float32 vertices and the shader uses a separate edge5 rule.
    if(5!=SHADER && (!solid(5) || (inside(a.l)&&inside(a.r)&&inside(b.l)&&inside(b.r)))) {
        float ly=MIN(MIN(a.l.y,a.r.y),MIN(b.l.y,b.r.y));
        float hy=MAX(MAX(a.l.y,a.r.y),MAX(b.l.y,b.r.y));
        if(FLOOR(ly+.5f)>FLOOR(hy-.5f))return;
    }
#endif
    Vertex ar = a.r, br = b.r;
#ifdef WEFT_ROW_COMMANDS
    if (join5 && 5 == SHADER) {
        const float ax=a.r.x-a.l.x, ay=a.r.y-a.l.y, bx=b.r.x-b.l.x, by=b.r.y-b.l.y;
        if (madd(ax,bx,ay*by)<0) { Vertex tmp=b.l; b.l=b.r; b.r=tmp; br=b.r; }
        join5=0;
    }
#endif
    if (join5 && madd(b.l.x - a.l.x, b.r.x - a.r.x, (b.l.y - a.l.y) * (b.r.y - a.r.y)) < 0) {
        ar = b.r;
        br = a.r;
    }
    emit5(v, a.l, b.l, ar);
    emit5(v, ar, b.l, br);
}
static Vertex edge5(View *v, Sample s, float nx, float ny, int side) {
    float radial = s.r * side, halfWidth;
    Vertex p = {madd(nx, radial, s.x), madd(ny, radial, s.y), 0, 0, s.threshold, 0};
#ifdef WEFT_ROW_COMMANDS
    if (solid(5) || 5==HIGHLIGHT) {
#else
    if (solid(5)) {
#endif
        p.u = 5 == MECHANICAL ? s.len * v->mechLength : s.r;
        p.v = -radial;
    } else if (grain(5)) {
        halfWidth = s.r * v->grainHalf;
        p.u = s.len * v->grainLength;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    } else {
        halfWidth = s.r * 1.5f;
        p.u = s.len * 0.02f;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    }
    return p;
}
static Section section5(View *v, Sample s, float nx, float ny) {
    return (Section){edge5(v, s, nx, ny, -1), edge5(v, s, nx, ny, 1)};
}


static void cap5(View *v, Sample s, Section e, int start) {
    if (s.r <= 0)
        return;
    Section curr = e;
    if (start) {
        curr.l.x = e.r.x;
        curr.l.y = e.r.y;
        curr.r.x = e.l.x;
        curr.r.y = e.l.y;
    }
    float a = heading(s, curr.l);
    int count = MIN(30, (int)__builtin_ceil((float)(s.r * PI) / PI));
#ifdef WEFT_ROW_COMMANDS
    if(5==SHADER)count=MIN(30,(int)__builtin_ceil((s.r*PI)/PI));
#endif
    if (!count)
        return;
    int pairs = count <= 3 ? 1 : count / 2;
    float step = (float)(PI / count), near = a + step, far = (a + (float)PI) - step;
    for (int i = 0; i < pairs; i++) {
        Section next = {radial(s, near, 1, curr.l), radial(s, far, 1, curr.r)};
        quad5(v, curr, next, 0);
        curr = next;
        near += step;
        far -= step;
    }
}
static void join5(View *v, Sample s, Section before, Section after) {
    // A dot product comfortably inside the same shallow-turn sector avoids
    // two atan2 calls. Keep the native angle decision near the sector edge5.
    double ax = (float)(before.l.x - s.x), ay = (float)(before.l.y - s.y);
    double bx = (float)(after.l.x - s.x), by = (float)(after.l.y - s.y);
    double dot = ax * bx + ay * by;
    if (dot > 0 && dot * dot > 0.9375 * (ax * ax + ay * ay) * (bx * bx + by * by)) {
        quad5(v, after, before, 1);
        return;
    }
    float a = heading(s, before.l), turn = heading(s, after.l) - a;
#ifdef WEFT_ROW_COMMANDS
    double wrap = 5==SHADER ? (float)PI : PI;
#else
    const double wrap = PI;
#endif
    if (turn < -wrap)
        turn += (float)(2 * PI);
    else if (turn > wrap)
        turn -= (float)(2 * PI);
#ifdef WEFT_ROW_COMMANDS
    const int floatAngle = 5==SHADER || 5==PENCIL;
#else
    const int floatAngle = 5==PENCIL;
#endif
    if (ABS(turn) < (floatAngle ? (float)(PI / 10) : PI / 10)) {
        quad5(v, after, before, 1);
        return;
    }
    int count = MIN(30, (int)__builtin_ceil(ABS(turn * s.r) / PI));
    float step = turn / count;
    for (int i = 0; i < count; i++) {
        a += step;
        Section next = {radial(s, a, 1, before.l), radial(s, a, -1, before.r)};
#ifdef WEFT_ROW_COMMANDS
        quad5(v, before, next, 5!=SHADER);
#else
        quad5(v, before, next, 1);
#endif
        before = next;
    }
}

static void mesh5(View *v, const Point *points, int count, double length0, int precise) {
    Sample first = {0}, prev = {0};
    Section firstEdge = {0}, prevEdge = {0};
    int active = 0;
    float length = (float)length0 * (float)v->scale;
    for (int i = 0; i < count; i++) {
        const Point *p = points + i;
        // Marker and Paintbrush apply the camera translation before subtracting
        // the tile origin. Preserve that order at float32 rounding boundaries.
#ifdef WEFT_ROW_COMMANDS
        float x = (grain(5)||5==HIGHLIGHT) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = (grain(5)||5==HIGHLIGHT) ? (float)((p->y * v->scale + v->oy) - v->ty)
#else
        float x = grain(5) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = grain(5) ? (float)((p->y * v->scale + v->oy) - v->ty)
#endif
                                  : map(p->y, v, v->oy - v->ty, precise);
        Sample s = {x, y, 0, length, 0};
        float w = (float)(p->width * 0.25);
        s.r = (grain(5) ? w * (float)v->scale : madd(w, (float)v->scale, 0.75f)) * 0.5f;
        if (5 == PENCIL)
            s.threshold = madd((float)(p->pressure / 255), 165, 35);
        if (5 == MARKER) {
            float speed = (float)(p->speed * 0.25), t = (speed - 3) / 97;
            s.threshold = speed < 3 ? 255 : speed > 100 ? 153 : (1 - (t * t * (3 - 2 * t)) * 0.4f) * 255;
        }
        if (5 == PAINTBRUSH || 5 == MECHANICAL) {
            float speed = (float)(p->speed * 0.25), pressure = (float)(p->pressure / 255);
            float t = pressure / 0.7f;
            float force = pressure <= 0.7f ? t * t * madd(-2, t, 3) : 1;
            float bt = (speed - 5) / 25;
            float smooth = bt * bt * madd(-2, bt, 3);
            if (5 == MECHANICAL) {
                force = pressure <= 0.7f ? madd(force, 0.5f, 0.5f) : 1;
                float bright = speed < 5 ? 255 : speed > 30 ? 205 : madd(-50, smooth, 255);
                float center = (int)(force * bright) / 255.0f;
                v->forceLow = center - 0.1f;
                v->forceHigh = center + 0.1f;
                v->radius = s.r;
            } else {
                float wt = (speed - 5) / 45;
                float factor = speed < 5    ? 1
                               : speed > 50 ? 0.7f
                                            : madd(-0.3f, wt * wt * madd(-2, wt, 3), 1);
                s.r = (w * (float)v->scale * factor) * 0.5f;
                s.threshold = force * (speed < 5 ? 255 : speed > 30 ? 120 : madd(-135, smooth, 255));
            }
        }
#ifdef WEFT_ROW_COMMANDS
        if(5==SHADER){
            float speed=(float)(p->speed*.25),factor=1.f;
            if(speed>10.f)factor=.8f;
            else if(speed>=2.f){
                float t=(speed-2.f)*.125f;
                factor=madd(madd(-(t*t),madd(-t,2.f,3.f),1.f),.2f,.8f);
            }
            v->opacity=(unsigned)(255.f*MIN(1.f,madd((float)(p->pressure/255.),.3f,factor)));
        }
#endif
        if (!i) {
            first = prev = s;
            continue;
        }
        float dx = s.x - prev.x, dy = s.y - prev.y, dist = __builtin_sqrtf(madd(dx, dx, dy * dy));
        if (!dist)
            continue;
        length += dist;
        s.len = length;
        float nx = -dy / dist, ny = dx / dist;
        Section from = section5(v, prev, nx, ny), to = section5(v, s, nx, ny);
#ifdef WEFT_ROW_COMMANDS
        if (active) {
            if(5==HIGHLIGHT)quad5(v,prevEdge,from,1);else if(!0)join5(v, prev, prevEdge, from);
        }
        else {
            firstEdge = from;
            if (!0&&!solid(5)&&5!=HIGHLIGHT)
                cap5(v, prev, from, 1);
        }
        double dw=(p->width-points[i-1].width)/8.;
        double pageDx=p->x-points[i-1].x, pageDy=p->y-points[i-1].y;
        if(!0 || (5==MARKER && dw*dw>pageDx*pageDx+pageDy*pageDy))quad5(v, from, to, 0);
#else
        if (active)
            join5(v, prev, prevEdge, from);
        else {
            firstEdge = from;
            if (!solid(5))
                cap5(v, prev, from, 1);
        }
        quad5(v, from, to, 0);
#endif
        if (!active && solid(5))
            cap5(v, prev, from, 1);
        prev = s;
        prevEdge = to;
        active = 1;
    }
#ifdef WEFT_ROW_COMMANDS
    if (active && !0 && 5!=HIGHLIGHT) {
#else
    if (active) {
#endif
#ifdef WEFT_ROW_COMMANDS
        if(5==SHADER){cap5(v,prev,prevEdge,0);return;}
#endif
        if (!grain(5) && first.x == prev.x && first.y == prev.y) {
            if (5 == PENCIL) {
                Vertex l = prevEdge.l, r = prevEdge.r;
                l.x = firstEdge.l.x;
                l.y = firstEdge.l.y;
                r.x = firstEdge.r.x;
                r.y = firstEdge.r.y;
                firstEdge = (Section){l, r};
            }
            join5(v, prev, prevEdge, firstEdge);
        } else
            cap5(v, prev, prevEdge, 0);
    }
}
static void triangle6(View *view, Vertex a, Vertex b, Vertex c) {
    switch (6) {
#ifdef WEFT_ROW_COMMANDS
    case SHADER: shader_triangle(view,a,b,c); break;
    case HIGHLIGHT: scan(view,a,b,c,HIGHLIGHT); break;
#endif
    case PENCIL:
        scan(view, a, b, c, PENCIL);
        break;
    case SOLID:
        scan(view, a, b, c, SOLID);
        break;
    case MECHANICAL:
        scan(view, a, b, c, MECHANICAL);
        break;
    default:
        scan(view, a, b, c, MARKER);
        break;
    }
}


// Solid meshes use the stock clipper's diagonal and blending order at tile edges.
static void clip6(View *view, Vertex a, Vertex b, Vertex c, int stage) {
    if (stage == 4) {
        triangle6(view, a, b, c);
        return;
    }
    int axis = stage / 2, upper = stage & 1;
    float bound = upper ? (axis ? TH : TW) : 0;
    if (coord(b, axis) < coord(a, axis))
        swap(&a, &b);
    if (coord(a, axis) <= coord(c, axis))
        swap(&b, &c);
    else {
        Vertex old = a;
        a = c;
        c = b;
        b = old;
    }
    if (coord(c, axis) <= coord(b, axis))
        swap(&b, &c);
    float x = coord(a, axis), y = coord(b, axis), z = coord(c, axis);
    if ((upper && bound > z) || (!upper && bound < x)) {
        clip6(view, a, b, c, stage + 1);
        return;
    }
    if (upper && bound > y) {
        Vertex ca = intersect(c, a, axis, bound), cb = intersect(c, b, axis, bound);
        if (!axis)
            clip6(view, b, ca, cb, stage + 1);
        clip6(view, a, b, ca, stage + 1);
        if (axis)
            clip6(view, b, ca, cb, stage + 1);
    } else if (upper && bound > x)
        clip6(view, a, intersect(a, c, axis, bound), intersect(a, b, axis, bound), stage + 1);
    else if (!upper && bound < y) {
        Vertex ab = intersect(a, b, axis, bound), ac = intersect(a, c, axis, bound);
        clip6(view, ab, ac, b, stage + 1);
        clip6(view, ac, b, c, stage + 1);
    } else if (!upper && bound < z)
        clip6(view, intersect(c, a, axis, bound), intersect(c, b, axis, bound), c, stage + 1);
}

static inline void emit6(View *v, Vertex a, Vertex b, Vertex c) {
#ifdef WEFT_ROW_COMMANDS
    // A native scan can round onto either neighbouring pixel at a boundary.
    int l=MAX(0,-v->tx)-2,t=MAX(0,-v->ty)-2,r=MIN(TW,v->w-v->tx)+2,end=MIN(TH,v->h-v->ty)+2;
    if((a.x<l&&b.x<l&&c.x<l)||(a.x>r&&b.x>r&&c.x>r)||(a.y<t&&b.y<t&&c.y<t)||(a.y>end&&b.y>end&&c.y>end))return;
#endif
    if (solid(6) && !(inside(a) && inside(b) && inside(c)))
        clip6(v, a, b, c, 0);
    else
        triangle6(v, a, b, c);
}
static void quad6(View *v, Section a, Section b, int join6) {
#ifdef WEFT_ROW_COMMANDS
    // Only fully interior triangles use the plain scan; boundary clipping
    // recomputes float32 vertices and the shader uses a separate edge6 rule.
    if(6!=SHADER && (!solid(6) || (inside(a.l)&&inside(a.r)&&inside(b.l)&&inside(b.r)))) {
        float ly=MIN(MIN(a.l.y,a.r.y),MIN(b.l.y,b.r.y));
        float hy=MAX(MAX(a.l.y,a.r.y),MAX(b.l.y,b.r.y));
        if(FLOOR(ly+.5f)>FLOOR(hy-.5f))return;
    }
#endif
    Vertex ar = a.r, br = b.r;
#ifdef WEFT_ROW_COMMANDS
    if (join6 && 6 == SHADER) {
        const float ax=a.r.x-a.l.x, ay=a.r.y-a.l.y, bx=b.r.x-b.l.x, by=b.r.y-b.l.y;
        if (madd(ax,bx,ay*by)<0) { Vertex tmp=b.l; b.l=b.r; b.r=tmp; br=b.r; }
        join6=0;
    }
#endif
    if (join6 && madd(b.l.x - a.l.x, b.r.x - a.r.x, (b.l.y - a.l.y) * (b.r.y - a.r.y)) < 0) {
        ar = b.r;
        br = a.r;
    }
    emit6(v, a.l, b.l, ar);
    emit6(v, ar, b.l, br);
}
static Vertex edge6(View *v, Sample s, float nx, float ny, int side) {
    float radial = s.r * side, halfWidth;
    Vertex p = {madd(nx, radial, s.x), madd(ny, radial, s.y), 0, 0, s.threshold, 0};
#ifdef WEFT_ROW_COMMANDS
    if (solid(6) || 6==HIGHLIGHT) {
#else
    if (solid(6)) {
#endif
        p.u = 6 == MECHANICAL ? s.len * v->mechLength : s.r;
        p.v = -radial;
    } else if (grain(6)) {
        halfWidth = s.r * v->grainHalf;
        p.u = s.len * v->grainLength;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    } else {
        halfWidth = s.r * 1.5f;
        p.u = s.len * 0.02f;
        p.v = -halfWidth * side;
        p.h = halfWidth;
    }
    return p;
}
static Section section6(View *v, Sample s, float nx, float ny) {
    return (Section){edge6(v, s, nx, ny, -1), edge6(v, s, nx, ny, 1)};
}


static void cap6(View *v, Sample s, Section e, int start) {
    if (s.r <= 0)
        return;
    Section curr = e;
    if (start) {
        curr.l.x = e.r.x;
        curr.l.y = e.r.y;
        curr.r.x = e.l.x;
        curr.r.y = e.l.y;
    }
    float a = heading(s, curr.l);
    int count = MIN(30, (int)__builtin_ceil((float)(s.r * PI) / PI));
#ifdef WEFT_ROW_COMMANDS
    if(6==SHADER)count=MIN(30,(int)__builtin_ceil((s.r*PI)/PI));
#endif
    if (!count)
        return;
    int pairs = count <= 3 ? 1 : count / 2;
    float step = (float)(PI / count), near = a + step, far = (a + (float)PI) - step;
    for (int i = 0; i < pairs; i++) {
        Section next = {radial(s, near, 1, curr.l), radial(s, far, 1, curr.r)};
        quad6(v, curr, next, 0);
        curr = next;
        near += step;
        far -= step;
    }
}
static void join6(View *v, Sample s, Section before, Section after) {
    // A dot product comfortably inside the same shallow-turn sector avoids
    // two atan2 calls. Keep the native angle decision near the sector edge6.
    double ax = (float)(before.l.x - s.x), ay = (float)(before.l.y - s.y);
    double bx = (float)(after.l.x - s.x), by = (float)(after.l.y - s.y);
    double dot = ax * bx + ay * by;
    if (dot > 0 && dot * dot > 0.9375 * (ax * ax + ay * ay) * (bx * bx + by * by)) {
        quad6(v, after, before, 1);
        return;
    }
    float a = heading(s, before.l), turn = heading(s, after.l) - a;
#ifdef WEFT_ROW_COMMANDS
    double wrap = 6==SHADER ? (float)PI : PI;
#else
    const double wrap = PI;
#endif
    if (turn < -wrap)
        turn += (float)(2 * PI);
    else if (turn > wrap)
        turn -= (float)(2 * PI);
#ifdef WEFT_ROW_COMMANDS
    const int floatAngle = 6==SHADER || 6==PENCIL;
#else
    const int floatAngle = 6==PENCIL;
#endif
    if (ABS(turn) < (floatAngle ? (float)(PI / 10) : PI / 10)) {
        quad6(v, after, before, 1);
        return;
    }
    int count = MIN(30, (int)__builtin_ceil(ABS(turn * s.r) / PI));
    float step = turn / count;
    for (int i = 0; i < count; i++) {
        a += step;
        Section next = {radial(s, a, 1, before.l), radial(s, a, -1, before.r)};
#ifdef WEFT_ROW_COMMANDS
        quad6(v, before, next, 6!=SHADER);
#else
        quad6(v, before, next, 1);
#endif
        before = next;
    }
}

static void mesh6(View *v, const Point *points, int count, double length0, int precise) {
    Sample first = {0}, prev = {0};
    Section firstEdge = {0}, prevEdge = {0};
    int active = 0;
    float length = (float)length0 * (float)v->scale;
    for (int i = 0; i < count; i++) {
        const Point *p = points + i;
        // Marker and Paintbrush apply the camera translation before subtracting
        // the tile origin. Preserve that order at float32 rounding boundaries.
#ifdef WEFT_ROW_COMMANDS
        float x = (grain(6)||6==HIGHLIGHT) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = (grain(6)||6==HIGHLIGHT) ? (float)((p->y * v->scale + v->oy) - v->ty)
#else
        float x = grain(6) ? (float)((p->x * v->scale + v->ox) - v->tx)
                                  : map(p->x, v, v->ox - v->tx, precise);
        float y = grain(6) ? (float)((p->y * v->scale + v->oy) - v->ty)
#endif
                                  : map(p->y, v, v->oy - v->ty, precise);
        Sample s = {x, y, 0, length, 0};
        float w = (float)(p->width * 0.25);
        s.r = (grain(6) ? w * (float)v->scale : madd(w, (float)v->scale, 0.75f)) * 0.5f;
        if (6 == PENCIL)
            s.threshold = madd((float)(p->pressure / 255), 165, 35);
        if (6 == MARKER) {
            float speed = (float)(p->speed * 0.25), t = (speed - 3) / 97;
            s.threshold = speed < 3 ? 255 : speed > 100 ? 153 : (1 - (t * t * (3 - 2 * t)) * 0.4f) * 255;
        }
        if (6 == PAINTBRUSH || 6 == MECHANICAL) {
            float speed = (float)(p->speed * 0.25), pressure = (float)(p->pressure / 255);
            float t = pressure / 0.7f;
            float force = pressure <= 0.7f ? t * t * madd(-2, t, 3) : 1;
            float bt = (speed - 5) / 25;
            float smooth = bt * bt * madd(-2, bt, 3);
            if (6 == MECHANICAL) {
                force = pressure <= 0.7f ? madd(force, 0.5f, 0.5f) : 1;
                float bright = speed < 5 ? 255 : speed > 30 ? 205 : madd(-50, smooth, 255);
                float center = (int)(force * bright) / 255.0f;
                v->forceLow = center - 0.1f;
                v->forceHigh = center + 0.1f;
                v->radius = s.r;
            } else {
                float wt = (speed - 5) / 45;
                float factor = speed < 5    ? 1
                               : speed > 50 ? 0.7f
                                            : madd(-0.3f, wt * wt * madd(-2, wt, 3), 1);
                s.r = (w * (float)v->scale * factor) * 0.5f;
                s.threshold = force * (speed < 5 ? 255 : speed > 30 ? 120 : madd(-135, smooth, 255));
            }
        }
#ifdef WEFT_ROW_COMMANDS
        if(6==SHADER){
            float speed=(float)(p->speed*.25),factor=1.f;
            if(speed>10.f)factor=.8f;
            else if(speed>=2.f){
                float t=(speed-2.f)*.125f;
                factor=madd(madd(-(t*t),madd(-t,2.f,3.f),1.f),.2f,.8f);
            }
            v->opacity=(unsigned)(255.f*MIN(1.f,madd((float)(p->pressure/255.),.3f,factor)));
        }
#endif
        if (!i) {
            first = prev = s;
            continue;
        }
        float dx = s.x - prev.x, dy = s.y - prev.y, dist = __builtin_sqrtf(madd(dx, dx, dy * dy));
        if (!dist)
            continue;
        length += dist;
        s.len = length;
        float nx = -dy / dist, ny = dx / dist;
        Section from = section6(v, prev, nx, ny), to = section6(v, s, nx, ny);
#ifdef WEFT_ROW_COMMANDS
        if (active) {
            if(6==HIGHLIGHT)quad6(v,prevEdge,from,1);else if(!0)join6(v, prev, prevEdge, from);
        }
        else {
            firstEdge = from;
            if (!0&&!solid(6)&&6!=HIGHLIGHT)
                cap6(v, prev, from, 1);
        }
        double dw=(p->width-points[i-1].width)/8.;
        double pageDx=p->x-points[i-1].x, pageDy=p->y-points[i-1].y;
        if(!0 || (6==MARKER && dw*dw>pageDx*pageDx+pageDy*pageDy))quad6(v, from, to, 0);
#else
        if (active)
            join6(v, prev, prevEdge, from);
        else {
            firstEdge = from;
            if (!solid(6))
                cap6(v, prev, from, 1);
        }
        quad6(v, from, to, 0);
#endif
        if (!active && solid(6))
            cap6(v, prev, from, 1);
        prev = s;
        prevEdge = to;
        active = 1;
    }
#ifdef WEFT_ROW_COMMANDS
    if (active && !0 && 6!=HIGHLIGHT) {
#else
    if (active) {
#endif
#ifdef WEFT_ROW_COMMANDS
        if(6==SHADER){cap6(v,prev,prevEdge,0);return;}
#endif
        if (!grain(6) && first.x == prev.x && first.y == prev.y) {
            if (6 == PENCIL) {
                Vertex l = prevEdge.l, r = prevEdge.r;
                l.x = firstEdge.l.x;
                l.y = firstEdge.l.y;
                r.x = firstEdge.r.x;
                r.y = firstEdge.r.y;
                firstEdge = (Section){l, r};
            }
            join6(v, prev, prevEdge, firstEdge);
        } else
            cap6(v, prev, prevEdge, 0);
    }
}
API void paint(uint32_t *pixels, int w, int h, int ox, int oy, double scale, int brush, const Point *points,
               int count, double length, uint32_t color, int precise, int left, int top, int right,
               int bottom, int transparent, uint8_t *alpha, unsigned opacity) {
    View v = {pixels, color, w, h, 0, 0, ox, oy, scale, brush, transparent};
    v.alpha = alpha;
    v.scale32=(float)scale;
    v.scaleResidual=scale-v.scale32;
    v.grainHalf=1.5f/v.scale32;
    v.grainLength=.02f/v.scale32;
    v.mechLength=(float)(.01/v.scale32);
    v.opacity = opacity;
    int firstX = ox + (int)__builtin_floor((MAX(0, left) - (double)ox) / TW) * TW;
    int firstY = oy + (int)__builtin_floor((MAX(0, top) - (double)oy) / TH) * TH;
    for (v.ty = firstY; v.ty < MIN(h, bottom); v.ty += TH)
        for (v.tx = firstX; v.tx < MIN(w, right); v.tx += TW)
            switch (brush) {case 0: mesh0(&v,points,count,length,precise && solid(brush));break;case 1: mesh1(&v,points,count,length,precise && solid(brush));break;case 2: mesh2(&v,points,count,length,precise && solid(brush));break;case 3: mesh3(&v,points,count,length,precise && solid(brush));break;case 4: mesh4(&v,points,count,length,precise && solid(brush));break;case 5: mesh5(&v,points,count,length,precise && solid(brush));break;case 6: mesh6(&v,points,count,length,precise && solid(brush));break;}
}

API void present(uint32_t *pixels, int count, int tinted, uint32_t rgb) {
    if (tinted) {
        uint32_t color = ((rgb >> 16) & 255) | (rgb & 0xff00) | ((rgb & 255) << 16);
        for (int i = 0; i < count; i++)
            pixels[i] = color | ((255 - (pixels[i] & 255)) << 24);
    } else {
        for (int i = 0; i < count; i++)
            if (pixels[i] == 0xffffffff)
                pixels[i] = 0;
    }
}
#ifdef WEFT_ROW_COMMANDS

#include "row-frame.h"
#endif
