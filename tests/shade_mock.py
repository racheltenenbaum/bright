"""Routing checks all of a map's shade sample points in one batched call
(shaded_points_by_index). Tests describe shade per point, as before; this
adapts such a per-point rule to the batched call."""
from unittest.mock import patch


def patch_points_shaded(side_effect=None, return_value=None):
    """side_effect: fn(lat, lng, polygons, index, sun_altitude) -> bool."""
    fn = side_effect if side_effect is not None else (lambda *a: return_value)
    return patch(
        "src.routing.shaded_points_by_index",
        side_effect=lambda points, *a: [fn(lat, lng, *a) for lat, lng in points],
    )
