// Stroke joins and caps use single-precision sincos on Paper Pro 3.29.
// Rounding Math.sin/cos to float afterwards can move a vertex by one ULP.
// Reduce the small angles used by the mesh to the nearest quarter turn and
// evaluate the tablet's degree 7/8 approximations before rounding once.
function component(angle: number, quarterTurn: number) {
  const turns = Math.round(angle * (2 / Math.PI));
  const x = angle - turns * (Math.PI / 2);
  const q = (turns + quarterTurn) & 3;
  const x2 = x * x;
  const x4 = x2 * x2;
  const value = q & 1
    ? 1 - 0.49999999725108224 * x2 + 0.041666623324344516 * x4
      + x4 * x2 * (-0.001388676379437604 + 0.000024390450703564542 * x2)
    : x - 0.16666654943701084 * (x * x2)
      + x * x4 * (0.008332178146138854 - 0.00019517298981385725 * x2);
  return Math.fround(q & 2 ? -value : value);
}

export const strokeSin = (angle: number) => component(angle, 0);
export const strokeCos = (angle: number) => component(angle, 1);
