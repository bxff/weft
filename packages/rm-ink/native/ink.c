// Direct pixel writer for the Paper Pro brush meshes. Coordinates within a stock
// tile and the order of float32 additions are part of the image format here.
#include <stddef.h>
#include <stdint.h>
#define API __attribute__((visibility("default")))
#define PI 3.14159265358979323846
enum { TILE_SHORT = 810, TILE_LONG = 1080 };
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
    int tileW, tileH;
#ifndef WEFT_ROW_COMMANDS
    float paperX, paperY;
    int fractional;
#endif
} View;
static uint8_t perm[512], paper[256 * 256];

static inline float madd(float a, float b, float c) {
    return (float)((double)a * b + c);
}
// A product of two float32s is exact in float64. Only a sum rounded onto
// a float32 midpoint can round the wrong way when converted back to float.
static __attribute__((noinline)) float round_midpoint(double product, double c, double sum) {
    float rounded = (float)sum;
    double error = __builtin_fabs(product) >= __builtin_fabs(c) ? (product - sum) + c : (c - sum) + product;
    return (sum - rounded) * error > 0 ? (float)(sum + (sum - rounded)) : rounded;
}
static inline float edge_x(float a, float b, float c) {
    double product = (double)a * b;
    union { double value; uint64_t bits; } sum = {product + c};
    // A double has 29 more fraction bits than a float.
    if (__builtin_expect((sum.bits & 0x1fffffff) == 0x10000000, 0))
        return round_midpoint(product, c, sum.value);
    return (float)sum.value;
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
static inline unsigned paper_noise(unsigned coarse, unsigned medium, unsigned fine) {
    return (7 * (2 * coarse / 6 + 3 * medium / 6 + fine / 6)) >> 3;
}
API void prepare_paper(void) {
    for (int y = 0; y < 256; y++)
        for (int x = 0; x < 256; x++)
            paper[y * 256 + x] = paper_noise(lattice(x, y), lattice(3 * x, 3 * y), lattice(7 * x, 7 * y));
}
// At a narrow tile-edge span the interpolated noise coordinates can
// exceed int32. Match ARM signed saturation before the byte wrap.
static inline int32_t signed_truncation(float n) {
    if (n >= 0x1p31f) return INT32_MAX;
    if (n <= -0x1p31f) return INT32_MIN;
    return n == n ? (int32_t)n : 0;
}
// The fast acceptance bounds assume that both weights are in [0, 255].
static inline int bounded_noise(float x, float y) {
    return ABS(x) < 0x1p24f && ABS(y) < 0x1p24f;
}
static inline unsigned noise(float x, float y) {
    unsigned i = (unsigned)signed_truncation(x) - (x < 0);
    unsigned j = (unsigned)signed_truncation(y) - (y < 0);
    unsigned wx = (unsigned)signed_truncation((x - (float)(int32_t)i) * 255.0f),
             wy = (unsigned)signed_truncation((y - (float)(int32_t)j) * 255.0f);
    unsigned a = perm[j & 255], b = perm[(j + 1) & 255];
    unsigned upper = perm[a + (i & 255)] * (255 - wx) + perm[a + ((i + 1) & 255)] * wx;
    unsigned lower = perm[b + (i & 255)] * (255 - wx) + perm[b + ((i + 1) & 255)] * wx;
    return (upper * (255 - wy) + lower * wy) >> 16;
}
static inline unsigned div255(unsigned a) {
    return (a + ((a + 257) >> 8)) >> 8;
}
#ifdef WEFT_ROW_COMMANDS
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
        float paperX = x - view->paperX, paperY = y - view->paperY;
        unsigned base = view->fractional
                            ? paper_noise(noise(paperX, paperY), noise(3 * paperX, 3 * paperY),
                                          noise(7 * paperX, 7 * paperY))
                            : paper[((int)paperY & 255) * 256 + ((int)paperX & 255)];
        if (base > threshold)
            return;
        if ((base + 31 <= threshold && bounded_noise(v.u, v.v)) ||
            base + (noise(v.u, v.v) >> 3) <= threshold) {
            *p = encoded;
            if (alpha)
                *alpha = view->opacity;
        }
    } else if (grain(brush)) {
        if (v.h == 0)
            return;
        float ratio = ABS(v.v / v.h);
        float t = (ratio - 0.5f) * 2;
        float coverage = ratio < 0.5f ? v.t : ratio > 1 ? 0 : v.t * (1 - t * t * (3 - 2 * t));
        int base = perm[perm[y & 255] + (x & 255)];
        int bounded = bounded_noise(v.u, v.v);
        if (bounded && (base >> 2) > coverage)
            return;
        // The high word is signed until the paper value has been added.
        if ((bounded && ((base + 3 * 255) >> 2) <= coverage) ||
            !(((unsigned)(base + 3 * (int16_t)noise(v.u, v.v)) >> 2) > coverage)) {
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
    return (Vertex){edge_x(offset, step.x, a.x), 0,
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
    // Shift both bounds down so a float just below 0.5 still paints row zero.
    int first = (int)FLOOR(start.y - 0.5f) + 1, last = (int)FLOOR(end.y - 0.5f);
    if (brush == PENCIL) {
        first = MAX(0, first);
        last = MIN(view->tileH - 1, last);
    }
    if (first > last || last + view->ty < 0 || first + view->ty >= view->h)
        return;
    Vertex shortEdge = grad(start, end, end.y - start.y);
    int longLeft = upper ? along.x < shortEdge.x : along.x > shortEdge.x;
    Vertex left = longLeft ? along : shortEdge, right = longLeft ? shortEdge : along;
    float dy = (upper ? last : first) + 0.5f - anchor.y;
    Vertex l = at(anchor, left, dy), r = at(anchor, right, dy);
    Vertex across = r.x == l.x ? (Vertex){0} : grad(l, r, r.x - l.x);
    float rx = r.x;
    if (upper && first != last) {
        l = at(anchor, left, first + 0.5f - anchor.y);
        rx = edge_x(first + 0.5f - anchor.y, right.x, anchor.x);
    }
    for (int y = first; y <= last; y++) {
        if ((unsigned)y < (unsigned)view->tileH && (unsigned)(y + view->ty) < (unsigned)view->h) {
            int x0 = MAX(0, (int)(l.x + 0.5f));
            int x1 = (int)(rx - 0.5f);
            x1 = MIN(view->tileW - 1, x1);
            x1 = MIN(x1, view->w - 1 - view->tx);
            Vertex v = at(l, across, x0 + 0.5f - l.x);
#ifdef WEFT_ROW_COMMANDS
            emit_span(view,x0,x1,y,v,across,brush);
#else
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
    // Match the scanline vertex order even for a folded cap.
    if (c.y < a.y)
        swap(&a, &c);
    if (c.y < b.y)
        swap(&b, &c);
    if (a.y == c.y)
        return;
    Vertex along = grad(a, c, c.y - a.y);
    half(view, a, b, a, along, 1, brush);
    half(view, b, c, c, along, 0, brush);
}
#ifdef WEFT_ROW_COMMANDS
#include "shader-rows.h"
#endif
static void triangle(View *view, Vertex a, Vertex b, Vertex c) {
    switch (view->brush) {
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
static inline float coord(Vertex v, int axis) {
    return axis ? v.y : v.x;
}
static Vertex intersect(Vertex a, Vertex b, int axis, float bound) {
    float t = (bound - coord(a, axis)) / (coord(b, axis) - coord(a, axis));
    Vertex v = {madd(t, b.x - a.x, a.x),
                madd(t, b.y - a.y, a.y),
                madd(t, b.u - a.u, a.u),
                madd(t, b.v - a.v, a.v),
                madd(t, b.t - a.t, a.t),
                madd(t, b.h - a.h, a.h)};
    if (axis)
        v.y = bound;
    else
        v.x = bound;
    return v;
}
// Stroke meshes use the stock clipper's diagonal and blending order at tile edges.
static void clip(View *view, Vertex a, Vertex b, Vertex c, int stage) {
    if (stage == 4) {
        triangle(view, a, b, c);
        return;
    }
    int axis = stage / 2, upper = stage & 1;
    float bound = upper ? (axis ? view->tileH : view->tileW) : 0;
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
        clip(view, a, b, c, stage + 1);
        return;
    }
    if (upper && bound > y) {
        Vertex ca = intersect(c, a, axis, bound), cb = intersect(c, b, axis, bound);
        if (!axis)
            clip(view, b, ca, cb, stage + 1);
        clip(view, a, b, ca, stage + 1);
        if (axis)
            clip(view, b, ca, cb, stage + 1);
    } else if (upper && bound > x)
        clip(view, a, intersect(a, c, axis, bound), intersect(a, b, axis, bound), stage + 1);
    else if (!upper && bound < y) {
        Vertex ab = intersect(a, b, axis, bound), ac = intersect(a, c, axis, bound);
        clip(view, ab, ac, b, stage + 1);
        clip(view, ac, b, c, stage + 1);
    } else if (!upper && bound < z)
        clip(view, intersect(c, a, axis, bound), intersect(c, b, axis, bound), c, stage + 1);
}
static inline int inside(const View *view, Vertex v) {
    return v.x >= 0 && v.x <= view->tileW && v.y >= 0 && v.y <= view->tileH;
}
static inline void emit(View *v, Vertex a, Vertex b, Vertex c) {
#ifdef WEFT_ROW_COMMANDS
    // A native scan can round onto either neighbouring pixel at a boundary.
    int l=MAX(0,-v->tx)-2,t=MAX(0,-v->ty)-2,r=MIN(v->tileW,v->w-v->tx)+2,end=MIN(v->tileH,v->h-v->ty)+2;
    if((a.x<l&&b.x<l&&c.x<l)||(a.x>r&&b.x>r&&c.x>r)||(a.y<t&&b.y<t&&c.y<t)||(a.y>end&&b.y>end&&c.y>end))return;
#endif
    if (!(inside(v, a) && inside(v, b) && inside(v, c)))
        clip(v, a, b, c, 0);
    else
        triangle(v, a, b, c);
}
static void quad(View *v, Section a, Section b, int join) {
    Vertex ar = a.r, br = b.r;
#ifdef WEFT_ROW_COMMANDS
    if (join && v->brush == SHADER) {
        const float ax=a.r.x-a.l.x, ay=a.r.y-a.l.y, bx=b.r.x-b.l.x, by=b.r.y-b.l.y;
        if (madd(ax,bx,ay*by)<0) { Vertex tmp=b.l; b.l=b.r; b.r=tmp; br=b.r; }
        emit(v, a.l, b.l, b.r);
        emit(v, b.r, b.l, a.r);
        return;
    }
#endif
    if (join && madd(b.l.x - a.l.x, b.r.x - a.r.x, (b.l.y - a.l.y) * (b.r.y - a.r.y)) < 0) {
        ar = b.r;
        br = a.r;
    }
    emit(v, a.l, b.l, ar);
    emit(v, ar, b.l, br);
}
static Vertex edge(View *v, Sample s, float nx, float ny, int side) {
    float radial = s.r * side, halfWidth;
    Vertex p = {madd(nx, radial, s.x), madd(ny, radial, s.y), 0, 0, s.threshold, 0};
#ifdef WEFT_ROW_COMMANDS
    if (solid(v->brush) || v->brush==HIGHLIGHT) {
#else
    if (solid(v->brush)) {
#endif
        p.u = v->brush == MECHANICAL ? s.len * (float)(0.01 / (float)v->scale) : s.r;
        p.v = -radial;
    } else if (grain(v->brush)) {
        halfWidth = s.r * (1.5f / (float)v->scale);
        p.u = s.len * (0.02f / (float)v->scale);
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
static Section section(View *v, Sample s, float nx, float ny) {
    return (Section){edge(v, s, nx, ny, -1), edge(v, s, nx, ny, 1)};
}
static Vertex radial(Sample s, float angle, int side, Vertex varying) {
    varying.x = madd(s.r * side, (float)js_cos(angle), s.x);
    varying.y = madd(s.r * side, (float)js_sin(angle), s.y);
    return varying;
}
static float heading(Sample s, Vertex v) {
    return (float)js_atan2(v.y - s.y, v.x - s.x);
}
static void cap(View *v, Sample s, Section e, int start) {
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
    if(v->brush==SHADER)count=MIN(30,(int)__builtin_ceil((float)(s.r*PI)/PI));
#endif
    if (!count)
        return;
    int pairs = count <= 3 ? 1 : count / 2;
    float step = (float)(PI / count), near = a + step, far = (a + (float)PI) - step;
    for (int i = 0; i < pairs; i++) {
        Section next = {radial(s, near, 1, curr.l), radial(s, far, 1, curr.r)};
        quad(v, curr, next, 0);
        curr = next;
        near += step;
        far -= step;
    }
}
static void join(View *v, Sample s, Section before, Section after) {
    // A dot product comfortably inside the same shallow-turn sector avoids
    // two atan2 calls. Keep the native angle decision near the sector edge.
    double ax = (float)(before.l.x - s.x), ay = (float)(before.l.y - s.y);
    double bx = (float)(after.l.x - s.x), by = (float)(after.l.y - s.y);
    double dot = ax * bx + ay * by;
    if (dot > 0 && dot * dot > 0.9375 * (ax * ax + ay * ay) * (bx * bx + by * by)) {
        quad(v, after, before, 1);
        return;
    }
    float a = heading(s, before.l), turn = heading(s, after.l) - a;
#ifdef WEFT_ROW_COMMANDS
    double wrap = v->brush==SHADER ? (float)PI : PI;
#else
    const double wrap = PI;
#endif
    if (turn < -wrap)
        turn += (float)(2 * PI);
    else if (turn > wrap)
        turn -= (float)(2 * PI);
#ifdef WEFT_ROW_COMMANDS
    const int floatAngle = v->brush==SHADER || v->brush==PENCIL;
#else
    const int floatAngle = v->brush==PENCIL;
#endif
    if (ABS(turn) < (floatAngle ? (float)(PI / 10) : PI / 10)) {
        quad(v, after, before, 1);
        return;
    }
    int count = MIN(30, (int)__builtin_ceil(ABS(turn * s.r) / PI));
    float step = turn / count;
    for (int i = 0; i < count; i++) {
        a += step;
        Section next = {radial(s, a, 1, before.l), radial(s, a, -1, before.r)};
        quad(v, before, next, 1);
        before = next;
    }
}
static inline float map(double p, double scale, int offset, int precise) {
    if (!precise)
        return (float)(p * scale + offset);
    double leading = p * (float)scale, sum = leading + offset, extra = sum - leading;
    return (float)(sum + ((leading - (sum - extra) + (offset - extra)) + p * (scale - (float)scale)));
}
static void mesh(View *v, const Point *points, int count, double length0, int precise) {
    // Select the opening nib before transforming saved positions into the tile.
    if (grain(v->brush)) {
        while (count > 1 && points[0].x == points[1].x && points[0].y == points[1].y) {
            points++;
            count--;
        }
    }
    Sample first = {0}, prev = {0};
    Section firstEdge = {0}, prevEdge = {0};
    int active = 0, gap = 0, missingStart = 0;
    float length = (float)length0 * (float)v->scale;
    for (int i = 0; i < count; i++) {
        const Point *p = points + i;
        // Translate once in tile space so strip offsets cannot erase a short segment.
        float x = map(p->x, v->scale, v->ox - v->tx, precise);
        float y = map(p->y, v->scale, v->oy - v->ty, precise);
        Sample s = {x, y, 0, length, 0};
        float w = (float)(p->width * 0.25);
        s.r = (grain(v->brush) ? w * (float)v->scale : madd(w, (float)v->scale, 0.75f)) * 0.5f;
        if (v->brush == PENCIL)
            s.threshold = madd((float)(p->pressure / 255), 165, 35);
        if (v->brush == MARKER) {
            float speed = (float)(p->speed * 0.25), t = (speed - 3) / 97;
            s.threshold = speed < 3 ? 255 : speed > 100 ? 153 : (1 - (t * t * (3 - 2 * t)) * 0.4f) * 255;
        }
        if (v->brush == PAINTBRUSH || v->brush == MECHANICAL) {
            float speed = (float)(p->speed * 0.25), pressure = (float)(p->pressure / 255);
            float t = pressure / 0.7f;
            float force = pressure <= 0.7f ? t * t * madd(-2, t, 3) : 1;
            float bt = (speed - 5) / 25;
            float smooth = bt * bt * madd(-2, bt, 3);
            if (v->brush == MECHANICAL) {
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
        if(v->brush==SHADER){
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
        if (!dist) {
            // A nonzero step can have zero squared length in float32.
            // Update the nib but never construct an infinite normal.
            if (dx || dy) {
                if (!active) missingStart = 1;
                gap = 1;
                active = 1;
                prev = s;
            }
            continue;
        }
        length += dist;
        s.len = length;
        float nx = -dy / dist, ny = dx / dist;
        Section from = section(v, prev, nx, ny), to = section(v, s, nx, ny);
#ifdef WEFT_ROW_COMMANDS
        if (active) {
            if (!gap) {
                if (v->brush == HIGHLIGHT) quad(v, prevEdge, from, 1);
                else if (!endsOnly) join(v, prev, prevEdge, from);
            }
        }
        else {
            firstEdge = from;
            if (!endsOnly && (v->brush == PENCIL || v->brush == SHADER))
                cap(v, prev, from, 1);
        }
        double dw=(p->width-points[i-1].width)/8.;
        double pageDx=p->x-points[i-1].x, pageDy=p->y-points[i-1].y;
        if(!endsOnly || (v->brush==MARKER && dw*dw>pageDx*pageDx+pageDy*pageDy))quad(v, from, to, 0);
#else
        if (active) {
            if (!gap) join(v, prev, prevEdge, from);
        } else {
            firstEdge = from;
            if (v->brush == PENCIL)
                cap(v, prev, from, 1);
        }
        quad(v, from, to, 0);
#endif
        if (!active && solid(v->brush))
            cap(v, prev, from, 1);
        prev = s;
        gap = 0;
        prevEdge = to;
        active = 1;
    }
#ifdef WEFT_ROW_COMMANDS
    if (active && v->brush == HIGHLIGHT) {
        if (!gap && !missingStart && first.x == prev.x && first.y == prev.y) {
            // The closing join uses the opening edge's positions and the final radius.
            firstEdge.l.u = firstEdge.r.u = prev.r;
            firstEdge.l.v = prev.r;
            firstEdge.r.v = -prev.r;
            quad(v, prevEdge, firstEdge, 1);
        }
        return;
    }
    if (active && !endsOnly) {
#else
    if (active) {
#endif
        int closed = first.x == prev.x && first.y == prev.y;
        if (!missingStart && grain(v->brush) && !closed) cap(v, first, firstEdge, 1);
        if (gap || (closed && missingStart)) return;
        if (closed) {
            if (v->brush == PENCIL || solid(v->brush) || grain(v->brush)) {
                Vertex l = prevEdge.l, r = prevEdge.r;
                l.x = firstEdge.l.x;
                l.y = firstEdge.l.y;
                r.x = firstEdge.r.x;
                r.y = firstEdge.r.y;
                firstEdge = (Section){l, r};
            }
            join(v, prev, prevEdge, firstEdge);
        } else
            cap(v, prev, prevEdge, 0);
    }
}
API void paint(uint32_t *pixels, int w, int h, int ox, int oy, double scale, int brush, const Point *points,
               int count, double length, uint32_t color, int precise, int left, int top, int right,
               int bottom, int transparent, uint8_t *alpha, unsigned opacity,
#ifndef WEFT_ROW_COMMANDS
               double anchorX, double anchorY,
#endif
               int landscape) {
    View v = {pixels, color, w, h, 0, 0, ox, oy, scale, brush, transparent};
    v.alpha = alpha;
    v.opacity = opacity;
    // Worker strips and cropped regions inherit the page's tile orientation.
    v.tileW = landscape ? TILE_LONG : TILE_SHORT;
    v.tileH = landscape ? TILE_SHORT : TILE_LONG;
    int firstX = ox + (int)__builtin_floor((MAX(0, left) - (double)ox) / v.tileW) * v.tileW;
    int firstY = oy + (int)__builtin_floor((MAX(0, top) - (double)oy) / v.tileH) * v.tileH;
    for (v.ty = firstY; v.ty < MIN(h, bottom); v.ty += v.tileH)
        for (v.tx = firstX; v.tx < MIN(w, right); v.tx += v.tileW) {
#ifndef WEFT_ROW_COMMANDS
            // Only the paper follows the anchor. Round once in tile coordinates,
            // independently of the worker band or screen origin.
            v.paperX = (float)(ox - v.tx + anchorX);
            v.paperY = (float)(oy - v.ty + anchorY);
            v.fractional = v.paperX != FLOOR(v.paperX) || v.paperY != FLOOR(v.paperY);
#endif
            mesh(&v, points, count, length, precise && solid(brush));
        }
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
