# Cascade Plume Explorer

See where smoke or methane from a single source travels over the next two to three days in Southern California, or how emissions across the Los Angeles basin add carbon monoxide.

**Open the app:** https://sudshu.github.io/cascade-plume-explorer/

Created by Sudhanshu Pandey, Jet Propulsion Laboratory, California Institute of Technology. Contact: sudhanshu.pandey@jpl.nasa.gov

## How it works

1. **Pick a place and time.** Click the map to place a source, then choose a past date or the latest weather forecast.
2. **Watch it spread.** CascadeNet, a neural network trained on 3 km simulations from WRF-Chem, a physics-based atmospheric model, maps the plume hour by hour using NOAA's HRRR weather.
3. **Check it against physics.** Compare shows the emulator beside the full WRF-Chem simulation for three 72-hour test periods.

Everything runs in your browser. The page downloads only the HRRR weather it needs, straight from NOAA's public archive on AWS (about 1 MB per hour of weather), and runs the model on your device. Source locations are never sent to a server. The first visit downloads about 20 MB, including the 18 MB model. Browsers without a suitable GPU download about 60 MB.

## Limits

Research prototype, not an official forecast or air quality index. Smoke is released at ground level with no plume rise or chemistry, so values near a fire are upper limits. Tested for sources in the Los Angeles basin.

## Run it on your own computer

From this folder, run:

```bash
python3 -m http.server 8090
```

Then open http://localhost:8090/. Offline use needs `localhost` or HTTPS.

## Data and credits

- Weather: NOAA High-Resolution Rapid Refresh (HRRR), from the HRRR-Zarr archive on AWS.
- Emissions for the basin CO map: EDGAR v8.1 (European Commission, Joint Research Centre), 2022, CC BY 4.0.
- Maps: USGS The National Map, Natural Earth, and NASA GIBS imagery.
- Place names: USGS GNIS and Natural Earth. Site coordinates from Wikipedia, Global Energy Monitor, California Beaches and Mapcarta (© OpenStreetMap contributors and GeoNames).
- Model runtime: our own WebGPU engine, or ONNX Runtime Web in browsers without a suitable GPU.
