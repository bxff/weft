/* Shader uses a single maximum shade per stroke and pixel. Each interval
 * carries the shade of the later sample, including the connecting join. */
static void shader_row(View *v, int y, int first, int end) {
    int py = y + v->ty;
    if ((unsigned)y >= (unsigned)v->tileH || (unsigned)py >= (unsigned)v->h) return;
    int left = MAX(first, MAX(0, -v->tx)) + v->tx;
    int right = MIN(end, MIN(v->tileW, v->w - v->tx)) + v->tx;
    if (left >= right) return;
    uint32_t row = py * ((v->w + 31) / 32);
    for (int bin = left / 32; bin <= (right - 1) / 32; bin++) {
        uint32_t j = used + 1;
        used += 2;
        if (used > capacity) continue;
        uint32_t k = row + bin;
        if (heads[k]) pool[tails[k]].u[0] = j;
        else heads[k] = j;
        tails[k] = j;
        pool[j] = (Word){.u = {0, (uint32_t)left, (uint32_t)(right - 1), strokeID}};
        pool[j + 1].u[0] = v->opacity;
    }
}

static void shader_triangle(View *v, Vertex a, Vertex b, Vertex c) {
    if (b.y < a.y) swap(&a, &b);
    if (c.y < b.y) swap(&b, &c);
    if (b.y < a.y) swap(&a, &b);
    if (a.y == c.y) return;
    float along = (c.x - a.x) / (c.y - a.y);
    float y = (float)__builtin_ceil((double)a.y - .5) + .5f;
    for (int upper = 1; upper >= 0; upper--) {
        Vertex begin = upper ? a : b, end = upper ? b : c, anchor = upper ? a : c;
        if (y >= end.y) continue;
        float slope = (end.x - begin.x) / (end.y - begin.y);
        int longLeft = upper ? along <= slope : along >= slope;
        float dl = longLeft ? along : slope, dr = longLeft ? slope : along;
        float l = edge_x(y - anchor.y, dl, anchor.x) + .5f;
        float r = edge_x(y - anchor.y, dr, anchor.x) + .5f;
        while (y < end.y) {
            if (y >= 0) shader_row(v, (int)y, (int)l, (int)r);
            y += 1.f;
            l += dl;
            r += dr;
        }
    }
}
