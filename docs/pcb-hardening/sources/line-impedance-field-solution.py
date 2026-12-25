"""Impedance of a PCB line cross-section from its electrostatic field: the reference
for src/shared/drc/line-impedance.ts. Not part of the app. Needs numpy and scipy.

    python3 line-impedance-field-solution.py ../../../src/core/backend/tests/fixtures/line-impedance-reference.json

prints every case of the file with the value it holds and the value computed now.

Method: bilinear finite elements on a graded grid, one half of the cross-section
(the middle is a wall at 0 V for the odd mode of a pair). The field energy gives the
capacitance with the dielectric, C, and without, C0; Z = 376.730313412 / sqrt(C * C0)
in units of the vacuum permittivity. The energy is an upper bound, so Z comes out low;
two gradings and an extrapolation take most of that away. Lengths in mm.
"""
import json
import sys

import numpy as np
import scipy.sparse as sparse
from scipy.sparse.linalg import spsolve

VACUUM_OHM = 376.730313412


def steps(start, end, first, ratio, both_ends):
    """Coordinates after `start` up to `end`, dense at the ends."""
    length = (end - start) / 2 if both_ends else end - start
    first = min(first, length / 3)
    points = [0.0]
    while points[-1] + first < length:
        points.append(points[-1] + first)
        first *= ratio
    points = np.array(points) * length / points[-1]
    if both_ends:
        points = np.concatenate([points, (2 * length - points)[::-1][1:]])
    return start + points[1:]


def grid(corners, far, first, ratio):
    corners = sorted(corners)
    corners = [c for i, c in enumerate(corners) if i == 0 or c - corners[i - 1] > 1e-9]
    parts = [[corners[0]]] + [steps(a, b, first, ratio, True) for a, b in zip(corners, corners[1:])]
    if far is not None:
        parts.append(steps(corners[-1], far, first, ratio, False))
    return np.concatenate(parts)


def capacitance(x, y, er, volts, wall):
    """Energy of the field for 1 V on the copper; `volts` is nan where the potential is free."""
    index = np.arange(len(x) * len(y)).reshape(len(x), len(y))
    corners = [index[:-1, :-1], index[1:, :-1], index[1:, 1:], index[:-1, 1:]]
    dx, dy = np.meshgrid(np.diff(x), np.diff(y), indexing="ij")
    along_x = np.array([[2, -2, -1, 1], [-2, 2, 1, -1], [-1, 1, 2, -2], [1, -1, -2, 2]]) / 6
    along_y = np.array([[2, 1, -1, -2], [1, 2, -2, -1], [-1, -2, 2, 1], [-2, -1, 1, 2]]) / 6
    rows, columns, values = [], [], []
    for i in range(4):
        for j in range(4):
            rows.append(corners[i].ravel())
            columns.append(corners[j].ravel())
            values.append(((along_x[i, j] * dy / dx + along_y[i, j] * dx / dy) * er).ravel())
    size = len(x) * len(y)
    stiffness = sparse.csr_matrix((np.concatenate(values), (np.concatenate(rows), np.concatenate(columns))), shape=(size, size))
    volts = volts.copy()
    if wall:
        volts[0, :] = 0.0
    volts = volts.ravel()
    free = np.isnan(volts)
    solution = np.where(free, 0.0, volts)
    solution[free] = spsolve(stiffness[free][:, free].tocsc(), -(stiffness @ solution)[free], permc_spec="MMD_AT_PLUS_A")
    return float(solution @ (stiffness @ solution))


def impedance(case, ratio):
    width, height, copper, er = case["widthMm"], case["heightMm"], case["copperMm"], case["er"]
    gap, far, cover = case.get("gapMm"), case.get("farHeightMm"), case.get("coverMm")
    left, right = (gap / 2, gap / 2 + width) if gap else (0.0, width / 2)
    top = height + copper
    xs, ys = [0.0, left, right], [0.0, height, top]
    if cover:
        xs += [right + cover] + ([left - cover] if left > cover else [])
        ys += [height + cover, top + cover]
    if far:
        ys.append(top + far)
    first = 2e-3 * min(height, far or height, width)
    x = grid(xs, right + (9 * (top + far) if far else 60 * height), first, ratio)
    y = grid(ys, None if far else top + 60 * height, first, ratio)
    volts = np.full((len(x), len(y)), np.nan)
    volts[:, 0] = volts[:, -1] = volts[-1, :] = 0.0
    volts[np.ix_((x >= left - 1e-9) & (x <= right + 1e-9), (y >= height - 1e-9) & (y <= top + 1e-9))] = 1.0
    middle_x, middle_y = np.meshgrid((x[1:] + x[:-1]) / 2, (y[1:] + y[:-1]) / 2, indexing="ij")
    material = np.where(bool(far) | (middle_y < height), er, 1.0)
    if cover:
        over_copper = (middle_x > left - cover) & (middle_x < right + cover) & (middle_y < top + cover)
        material[(middle_y > height) & ((middle_y < height + cover) | over_copper)] = case["coverEr"]
    halves = 1 if gap else 2
    air = halves * capacitance(x, y, np.ones_like(material), volts, bool(gap))
    filled = halves * capacitance(x, y, material, volts, bool(gap))
    return VACUUM_OHM / np.sqrt(air * filled)


def field_ohm(case):
    """Impedance of one track, or the differential impedance of a pair."""
    coarse, fine = impedance(case, 1.3), impedance(case, 1.15)
    ohm = fine + (fine - coarse) / ((np.log(1.3) / np.log(1.15)) ** 2 - 1)
    return 2 * ohm if case.get("gapMm") else ohm


if __name__ == "__main__":
    for case in json.load(open(sys.argv[1])):
        print(f"{case['fieldOhm']:9.3f} {field_ohm(case):9.3f}  {case}", flush=True)
