# Offline elevation provenance

Coverage includes the five Kowloon districts; it does not cover the whole of
Hong Kong. Full-map tunnel portal visuals remain unverified.
`elevation.json` records source URLs, hashes, datum, per-building quality, source
model profile nodes and the pilot's unmodified source-model heights.

## Government sources and terms

© Hong Kong SAR Government, Lands Department, DATA.GOV.HK.

- [Official 5 m DTM description](https://data.gov.hk/en-data/dataset/hk-landsd-openmap-5m-grid-dtm)
  explicitly gives **±5 m accuracy**, includes elevated roads/bridges, and depicts
  vegetation height. It is not bare earth. The published
  [ASC ZIP](https://www.landsd.gov.hk/landsd_psi_data/SMO/data/Whole_HK_DTM_5m.zip)
  contains one 302 MB ASC compressed to 28.7 MB. The importer streams compressed
  ranges, discards out-of-district rows, and resamples the district to a 10 m
  rendering grid in the game's metric coordinates via HK1980 / EPSG:2326.
  The retained `dtm` is source-derived; the lower-envelope `terrain` is an estimate.
- [CSDI 3D Spatial Data API](https://portal.csdi.gov.hk/csdi-webpage/apidoc/3d-spatial-data-api)
  documents freely available WGS84 Cesium 3D Tiles for **building** and
  **infrastructure**. Both root metadata endpoints were inspected. The public
  documentation example key is a public access example, not a private credential.
  `prepare_pilot.py` retrieves infrastructure tile `F_Tile_+3_1_0+R0_67.b3dm`,
  extracts glTF triangles, applies the official root ECEF translation/Y-up
  conversion, clips a 200 m square, and tests disconnected OSM bridge/ground
  intersections against the official surface triangles.
- The resulting pilot is **Yau Ma Tei Interchange over Hoi Wang Road** near
  22.312°N, 114.16485°E. R0 is the highest-detail published tile, not a survey
  certification. Source-model relative profiles are applied to covered bridge
  nodes; vertical alignment with the estimated district road datum is explicitly
  estimated, and grades are limited for the arcade simulation. Raw source-model
  ellipsoidal heights remain separately recorded. Do not treat this alignment as
  a verified ellipsoid-to-Hong-Kong-Principal-Datum conversion.
  `pilot-reference.json` retains the original clipped model, anchor heights and
  road geometry for offline elevation rebuilds. Changed pilot geometry or
  incompatible anchors cause a preparation error. A successful pilot refresh
  also replaces this reference.
- [3D-BIT00](https://data.gov.hk/en-data/dataset/hk-landsd-openmap-development-hkms-digital-3d-bit00)
  publishes building/infrastructure/terrain models in Max, 3ds, FBX and VRML.
  That bulk package is not downloaded: the bounded public infrastructure tile
  provides the pilot without a whole-city asset collection.

[DATA.GOV.HK terms](https://data.gov.hk/en/terms-and-conditions) and the
[3D API terms](https://portal.csdi.gov.hk/csdi-webpage/apidoc/3d-spatial-data-api)
permit browsing, downloading, reproduction and redistribution for commercial
and non-commercial use, conditional on source/IP attribution, compliance and
indemnity. Data are supplied as-is; the API also has a shared-bandwidth fair-use
policy. Government copyright and these terms remain applicable to the clipped
Government data; they are **not relicensed as ODbL or MIT**.

## Park Avenue / Central Park building reference

`building-models.json` is a separate bounded offline reference from the official
WGS84 building tileset, covering the selected neighbourhood
(22.3153, 114.1615) to (22.3178, 114.1635). `tools/prepare_building_models.py`
walks actual tile/node transforms and highest-detail intersecting leaves.
It inspects infrastructure too, but the missing roundabout podium is present
in the **building** model, not the nearby infrastructure tile.
The package records source URLs, byte counts, SHA-256 hashes and input hashes.
It currently contains 15 untextured models, including podiums and nine towers;
12 matched OSM extrusions are suppressed only in 3D. Unmatched source models
supplement missing structures. OSM footprint matching is estimated, not an
authoritative building identity lookup.

The roundabout centre is a real hole in the source podium. The alignment uses
source surfaces at mapped road-ring vertices instead (approximately 20.7 m
source height). Podium heights are compressed between source ground and deck
to the existing game ground/deck estimates. R0_721 is reconstructed as a filled
solid from the source outer contours, retaining the roundabout's centre hole.
Its top follows every intersecting elevated road, including interior branches
and ramps, rather than fitting the ring alone. Road-owned regions use flat ends
matching the rendered carriageway and a 1 mm seam allowance; square extensions
would incorrectly carry one segment's endpoint height into the next segment.
The support top is road height + 6 cm beneath the road's + 8 cm render offset.
Off-road regions blend nearby road heights, and shared-edge refinement closes
height cracks between surface triangles.
These fits use `RoadMap`'s runtime-corrected profiles, which can differ from raw
`elevation.json` after tunnel-clearance correction. Tower dimensions above the
source deck are retained. This is visual fitting, **not a verified datum
conversion or surveyed road/support height**.
Ground-road clearance prisms cut source geometry offline; the existing elevated
park footprint also excludes source podiums, but does not slice off tower wings.
Olympian Park retains its approved slab/supports.
Source towers at least 30 m high receive estimated foundations derived from
their actual lower-wall cross-sections, not rectangular streaming bounds.
Existing near-base support, mapped roads and elevated parks are excluded.
The foundations extend down to road-conformed terrain without moving original
tower vertices; `tower_base` records the original floor above the new model base.
These are visual support estimates, not surveyed basements or wall architecture.
Other source low-rise models retain their existing geometry.
Ordinary ground-level OSM building bottoms use the same road-lowered ground rule
as terrain rendering, avoiding hovering walls while retaining their rooftops.
Mapped positive minimum heights and elevated/stilt buildings remain open.
No source geometry changes road nodes, heights, connections, collision rules
or driving physics; standalone unmapped walls elsewhere are still not invented.

Runtime loading is local, rejects stale input hashes and invalid geometry, and
uses existing visual chunk streaming and building batches. Model arrays are
absent from the startup core. Limits are 2 MB / 20,000 triangles retained,
512 m per model footprint, and 160 resource reads / 32 MB during preparation.
No textures or mesh colliders
are imported. The 2D map retains the original OSM footprints.
Government attribution and terms above apply to these derived models too.

The retained package is 531,598 bytes / 19,084 triangles, below both runtime
limits. The isolated 180-frame route comparison checks p95 frame intervals
against the proposed 10% budget in desktop and phone-emulated Chromium.
With the structural-support revision, baseline/reference p95 frame intervals
were 16.8/16.8 ms in both desktop and phone emulation. Render p95 was
11.4/14.0 ms on desktop and 16.9/12.9 ms in phone emulation. Sampled road/support
separation was 1.87-2.70 cm. Five sampled lowest platform-road joints also
remained above the actual rendered terrain.
This is a bounded rendering sample, not physical-phone or all-hardware certification.

Building, podium and elevated-park fading selects individual features using a
screen-space ellipse twice the taxi's projected width and height, including
when turning, zooming or reducing scene resolution. Actual triangles must
intersect that ellipse above the taxi's base and before its farthest extent.
The entire selected feature then fades, including parts outside the ellipse;
unrelated features in the same render batch keep full opacity and depth writing.
Opaque and faded passes share geometry with complementary per-feature masks.
Blocking features become transparent immediately. When selection ends, their
opacity restores linearly over 200 ms, independently of frame rate. Attached
advertisements share their parent's transition; elevated parks and both kinds
of open platform use the same restoration timing. Re-entering the selection
immediately cancels restoration, while overview, culled features and reduced
motion restore opacity without animation. Fully restored features return to
the opaque depth-writing pass.
Tight bounds only prune candidates, not decide transparency.
Road fading retains its existing finite camera-to-taxi triangle intersections.

Park Avenue model R0_742 becomes a grey open paved platform rather than a roof.
The filled solid follows the source outer contours, excluding mapped road
footprints at every non-tunnel level and the approved elevated parks. A bounded
estimated apron bridges the approximately 5.75 m source-footprint gap to
ground-level Hoi Ting Road, avoiding neighbouring low-rise models. The surface
smoothly fits existing ground-road heights with an 8 cm render offset.
Protected tower pads retain the five Park Avenue tower floors at 16.37 m;
Central Park's platform and the approved park slab are unchanged. The ground
transition uses smooth distance-based blending between tower pads and roads.
This grading and apron are visual estimates, not surveyed ramps or a newly
drivable plaza. The platform uses an untextured paving material. Unlike buildings,
it does not use the expanded 2x screen selection region: it fades only when
actual platform triangles above the taxi's base intersect the finite
camera-to-taxi sightline. Surfaces at or below the taxi's base remain opaque
even when the camera is low.
Driving on top does not select it for fading; leaving an obstruction restores
opacity over 200 ms. A camera already beneath the platform does not trigger
fading when its view is clear. Individual platforms in the same
batch retain independent fade state. This uses current 3D positions, not road
layer tags alone. Heights, road exclusions and driving physics are unchanged.
The orange R0_721 roundabout/interior-road support is separately marked as an
open `podium`, preserving its existing source-facade treatment while using this
same conditional fading rule. It is batched separately from ordinary buildings.
The client also recognizes its stable source ID in older packages so active
shifts do not need a server restart merely to get the corrected fading policy.
Other roof faces sample a neutral texel in the artistic
facade atlas rather than its dark base strip. Colors are illustrative, not
official surface materials.

Mapped parks are rendered as green areas; rooftop gardens tagged `building=roof`
currently follow the canopy path, not vegetation rendering.
The Kowloon supplement includes some tagged trees, but they are not rendered;
the original download query does not request individual trees, shrubs or
grass/forest landcover. The official 3D API documents building
and infrastructure layers, not a separate vegetation layer, and this importer
deliberately discards imagery. No trees or planting layouts are inferred from a
plain roof or residential land-use polygon.

## OSM sources and estimates

© OpenStreetMap contributors, ODbL-1.0, retained bounded `source.osm.json`.
The original extract is from 2026-10-26; motorway and trunk roads, including
their link roads, were supplemented from OSM on 2026-11-11. The supplemental
timestamp is recorded separately in the source and district packages.
Kowloon additions come from the Geofabrik Hong Kong extract dated
2026-12-04; source URL, timestamp and SHA-256 are retained in the packages.
Existing elements were retained where the snapshots overlap.
All supported, accessible roads in the largest connected component are
drivable, including elevated flyovers, driveways, and parking aisles. Missing
OSM access tags do not establish that a road is legally open to taxis.
Nonzero-length OSM connector segments
are retained even when shorter than 0.5 m, so adjacent roads remain connected.
Some flyover components whose connections lie outside the district bounds are
still excluded; the game does not invent connections across the map boundary.
Building footprints are matched to original way IDs. `height` tags are used as
tagged real-world claims, **not independently verified measurements**.
`building:levels × 3.2 m` and the 18 m fallback are separate estimate categories.
No building's height is randomized in the elevation view.

Outside the pilot, road profiles are estimated from a 30 m neighborhood lower
envelope of the DTM plus 6 m per nonzero OSM road layer (and at least 6 m for
bridge/tunnel tags). Beneath OSM parks tagged with a positive layer and within
one 10 m grid cell of their edges, terrain is limited using the lower fifth of
nearby samples outside those areas (within 80 m, expanded if necessary). This estimates the ground where the DTM may
capture a raised park instead; it is not a surveyed ground level and can
underestimate genuine slopes. Shared graph-node
heights and grade-bounded propagation ensure continuous ramps, including reverse
edges. Propagation uses a graph-based lower envelope rather than a fixed number
of passes, so long road chains also converge. A single DTM cannot establish ground under a flyover: reconstructed ground
and underpass clearances must not be described as measured.
At map load, the shared-node heights are converted into monotone cubic Hermite
profiles. Two-neighbor continuations within a 60-degree bend use weighted
harmonic-mean endpoint grades; extrema, sharp bends and multi-road junctions
use zero grade. Reverse edges use the same physical profile. No smoothing
crosses disconnected graph nodes, even at coincident map coordinates.
At map load, independent tunnel and surface footprints are checked using their
estimated widths. A spatial index limits those checks to nearby road footprints;
the same clearance constraints are then applied. Where they overlap, the tunnel
floor is lowered to at least 6.05 m below a conservative bound on the surface road: 5 m for the estimated
tunnel interior, 1 m cover, and 5 cm for mesh interpolation. The local bound
covers the overlap footprint, connected junction owners and endpoint tangents
that may be zeroed during fitting; it may still be more conservative than necessary.
Connected portal approach segments on the same ground way are exempt when they
start within 25 m of the portal along the connected network; building passages
are not deep tunnels. If a separate surface branch connected near the portal
overlaps the portal and its estimated height makes the covered constraint
impossible, its overlapping portion within 25 m along the tunnel is modeled as
open air. The 3D shell is omitted over that interval; independent crossings
retain their clearance constraints. Such openings fail validation if the tunnel
profile exceeds 12% grade or junction blending overrides a remaining constraint.
Estimated node heights may be lowered by at most 5 m to fit a portal, without
changing official pilot anchors; original package heights and pilot geometry
remain unchanged on disk. Runtime adjustments and closure reasons are recorded
in `portal_height_adjustments` and `clearance_closed_segments`. If the fit exceeds
the bound, changes an anchor, fails to converge, or junction blending overrides
clearance, the affected physical tunnel segment is closed in both directions
and all remaining tunnel segments are checked again.
Smooth piecewise ramps aim for a 12% local grade, but may be steeper near fixed
portal heights outside the explicit openings.
The renderer locally lowers estimated terrain around explicit open ranges without
changing driving surfaces; this is not surveyed excavation. Numerical clearance
checks do not replace inspecting each new portal in 3D before shipping its data.
The source preparation's 12% bound applies to average segment grade; the cubic
profile's local grade can exceed that average. Python exports the profiles to the browser so
taxi pitch, slope forces, validation and rendered surfaces share the equations.
Matching also rejects overlapping fork surfaces differing by more than 0.35 m
at the car's centre; actual level changes must follow continuous shared-node ramps.
The same filter and endpoint/path slope speed budgets run in Python and JavaScript.
For grade `g` projected along the heading, gravity is
`9.81 × g / sqrt(1 + g²)` m/s² and the arcade speed cap is
`base maximum × (1 - 2 × min(0.12, |g|))`. Gravity does not turn pedal braking into
reverse; holding S still engages the existing low-speed reverse. A stationary
handbraked taxi does not roll downhill.

Bridge thickness 0.65 m and tunnel clearance 5 m are visual/game estimates.
`building_passage` stays at the connected road level but gets an interior shell.
Elevated parks render as slabs with estimated perimeter supports, placed away from
mapped road corridors. Where a lower-layer elevated road cannot clear a park
slab, its footprint cuts an opening in the slab. Ground-road footprints and
roads on lower mapped layers cut openings through buildings;
low, positively layered podiums overlapping an elevated park are opened beneath
the park. Elevated road decks do not automatically acquire support walls or
pillars outside the local building-reference coverage; standalone OSM walls
and bridge supports are not imported as features.
These openings and supports are visual estimates, not evidence of
surveyed structure. No new road ramps or pedestrian links between layers are
invented.
Terrain is visually carved around estimated ground roads and faded in tunnels.
Cars use existing swept 2D road-corridor containment on their current surface;
unconnected crossings never authorize a level switch. Decks support the car by
surface constraint, not rigid-body simulation. Buildings/pillars are not surveyed
3D solid colliders. These computed clearances are not surveyed tunnel depths.
The width audit records one closely spaced pair of disconnected service-road
segments near Wai Chi Lane whose estimated widths cannot satisfy the normal
separation margin without falling below the minimum drivable width. The pair
remains in `road-widths.json` and emits a startup warning; both OSM ways are
closed to gameplay rather than being silently merged.

## Rollout and validation

The district-wide estimated preview is enabled with the existing **3D** switch.
The interchange pilot and the bounded Park Avenue building reference are
official-model-derived; district-wide surveyed road/building/tunnel coverage
is not claimed complete. 2D presentation/settings
remain unchanged; the desired slope driving and server limits are shared.
No freeze-fix stage or discarded blocker/collider code is reinstated.

Focused tests cover equations, slopes/reverse headings, braking, node continuity,
source labels, pilot level separation, server speed rejection, rendered taxi and
guides, offline requests and a bounded renderer timing sample. Validation uses
isolated Playwright pages, never the user's live shift.
Terrain, road batches and instanced junction discs are spatially culled; the
elevated auto preset starts at 75% scene resolution, while HUD/minimap stay native.
Quality/performance preferences remain available. Comparative performance tests
use the same-machine legacy renderer as a baseline; software WebGL does not
guarantee the hardware reference's 24/55 FPS thresholds.
