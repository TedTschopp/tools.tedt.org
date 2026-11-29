# Edison Atlas data builder

These scripts generate the [browser data and GIS download](../../tool-src/tools/edison-atlas/data) from public source files. The [map application](../../tool-src/tools/edison-atlas) reads the generated files directly. The catalog build also produces the standalone offline edition.

## Build from the repository root

Use Python 3.11 or later. The first fetch downloads statewide source files into the builder’s local cache. The published input manifest records each URL and SHA-256. If a publisher has replaced a file since the release, the fetch reports the mismatch.

```sh
python3 -m venv scripts/edison-atlas/.venv
scripts/edison-atlas/.venv/bin/python -m pip install -r scripts/edison-atlas/requirements.txt
scripts/edison-atlas/.venv/bin/python scripts/edison-atlas/fetch.py
scripts/edison-atlas/.venv/bin/python scripts/edison-atlas/build.py
scripts/edison-atlas/.venv/bin/python scripts/edison-atlas/verify.py
npm run build
```

## Wildfire tier calculation

The builder clips each one-mile hex to SCE territory in the California Albers equal-area projection. It intersects that geometry with SCE’s published CPUC Tier 2 and Tier 3 polygons. Shared areas belong to Tier 3. The area outside both districts is a third class. The largest unrounded area determines the color of the hex. An exact tie goes to the higher tier. [Polygon intersections and classification](planning.py)

The inspector shows the three shares to hundredths of a percent. The builder assigns the last hundredths to the largest fractional remainders so each row totals 100%. The GIS fields are `cpuc_tier_dominant`, `cpuc_tier2_pct`, `cpuc_tier3_pct`, and `cpuc_outside_tiers_pct`. The earlier `cpuc_tier` field retains the point lookup. [GIS export](build.py) · [Independent checks](verify.py)

## Military land, protected-area access and place profiles

The access overlay combines Census TIGER/Line 2025 military land with the Restricted Access and No Public Access units in GreenInfo Network’s CPAD 2026a. The builder dissolves each class, intersects it with the service boundary in California Albers, and measures actual area inside each clipped hex. Different classes can overlap. The display uses a simplified union. In the GIS download, join the sparse table in `land-access.json` to the `tile` property of the one-mile GeoJSON. [Land-access and geography builder](civ_geography.py)

The same builder reads ACS 2020–2024 place estimates, including employment, household income, housing and electric heat. Place profiles use the Census place GEOID. Whole-metro profiles use the CBSA and USACiv’s national comparisons. [Census military boundaries](https://www2.census.gov/geo/tiger/TIGER2025/MIL/) · [California Protected Areas Database](https://calands.org/cpad/)

## Electric grid and planning geography

The atlas imports the transparent map images that ArcGIS renders from SCE's published transmission and distribution layers. Each request uses SCE's renderer and one California Albers extent at eight source pixels per mile at 1:253,440. Record ranges keep each operational layer under the export service limit. The builder verifies the complete inventory, checks 12 occupied and 12 empty regions per layer against SCE, and archives the original PNG bytes with SHA-256 checksums. The main map, overview inset and offline edition use those same images. The GIS download includes each PNG with its California Albers projection and world file. [Map import](grid_network.py) · [SCE planning portal](https://drpep.sce.com/drpep/?page=Page)

At intermediate zoom and in the offline edition, the atlas uses SCE’s archived multipart vector paths on the one-eighth-mile California Albers grid. The import preserves each part, vertex and pen, and compares geometry hashes before and after spatial indexing. The GIS package includes these regional drawings and the georeferenced prints. [Display import](grid_display.py) · [Independent checks](verify.py)

When an online one-mile hex spans at least 20 CSS pixels, the Civ map asks ArcGIS to render the original SCE transmission and distribution feature layers for the visible area. Each layer returns a transparent PNG in California Albers with a pan margin. While a drawing loads or a request fails, the map keeps the last live drawing in place and fills the area beyond its edges with regional routes. Each completed drawing replaces its full footprint, including gaps. The atlas checks the count in the requested extent against the feature service’s record limit. Dense views retain the complete regional vectors until a closer view fits. The legend identifies the drawing, reports availability, and provides a retry. The Utility layer menu can also draw SCE’s archived vector paths directly at any close zoom. Shared links preserve this choice with `routes=vectors`. [Atlas renderer](../../tool-src/tools/edison-atlas/js/drpep-overlay.js) · [ArcGIS map export](https://developers.arcgis.com/rest/services-reference/enterprise/exportwebmap-specification/)

The separate substation symbols show counts in clipped 12-mile reporting areas. [Substation counts](substations.py)

Project study areas and EV permitting jurisdictions are intersected with individual hexes. Incorporated cities take precedence over county permitting areas. The atlas carries SCE’s project stages, planned service years and GO-Biz scorecards with their ordinance and checklist links. Forecasts, historical profiles and screening tables retain their published reporting scope. [One-mile joins](planning_geography.py) · [Planning tables](drpep_data.py)

After fetching the source archive, run `python3 scripts/edison-atlas/sync_art.py` to reproduce the adapted MIT-licensed USACiv artwork.
