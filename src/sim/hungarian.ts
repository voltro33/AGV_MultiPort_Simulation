// Minimum-cost assignment (Hungarian algorithm with potentials, O(n^2 m)).
// Used by the matching dispatcher to pair vehicles with eligible jobs.

/**
 * @param cost rows x cols matrix
 * @returns for each row, the assigned column or -1
 */
export function hungarian(cost: number[][]): number[] {
  const rows = cost.length;
  if (rows === 0) return [];
  const cols = cost[0].length;
  if (cols === 0) return new Array(rows).fill(-1);

  if (rows > cols) {
    // Transpose so that every row of the solved problem gets a column.
    const t: number[][] = [];
    for (let j = 0; j < cols; j++) {
      const r = new Array(rows);
      for (let i = 0; i < rows; i++) r[i] = cost[i][j];
      t.push(r);
    }
    const colToRow = hungarian(t);
    const res = new Array(rows).fill(-1);
    for (let j = 0; j < cols; j++) if (colToRow[j] >= 0) res[colToRow[j]] = j;
    return res;
  }

  const n = rows;
  const m = cols;
  const u = new Float64Array(n + 1);
  const v = new Float64Array(m + 1);
  const p = new Int32Array(m + 1);
  const way = new Int32Array(m + 1);
  const minv = new Float64Array(m + 1);
  const used = new Uint8Array(m + 1);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    minv.fill(Infinity);
    used.fill(0);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const res = new Array(n).fill(-1);
  for (let j = 1; j <= m; j++) if (p[j] > 0) res[p[j] - 1] = j - 1;
  return res;
}
