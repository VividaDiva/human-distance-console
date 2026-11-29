# Human Distance Console

Seven-city (NYC, Berlin, Shanghai, Toronto, LA, Seattle, Edinburgh) dashboard of travel time, social-media text and a social distance index (v6).

Open `index.html` via GitHub Pages. Data come from the Human Distance project outputs; social-media labels are AI-made and under manual review. Street samples are AI-generated images, not photos.

## walk/ — 人际距离 phone recorder

`walk/` is an installable web app (iPhone: Safari → Share → Add to Home Screen). Walk with the phone and it records, once per second, how far the nearest person in front of the camera is (on-device COCO-SSD person detection, distance from box height, optional 2 m calibration) or a manually tapped Hall zone, then draws the day's interpersonal-distance curve. Data stay on the phone (IndexedDB); export CSV/JSON.
