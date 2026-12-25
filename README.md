# Damnatio

An animated pixel sorter that runs in the browser. Pixels whose brightness, hue or
saturation falls inside a moving band get sorted along lines, so the picture drifts and
smears as the band moves. Paint areas to limit where it sorts, bend the lines into flow
fields or waves, stack passes, loop keyframes, let Damnation slowly destroy the picture
and Repentance half heal it, then save a PNG or a GIF.

[Live](https://fiski.github.io/damnatio/)

## Run it locally

No build step. Serve the folder over http and open it:

```sh
python3 -m http.server
```

Then go to http://localhost:8000. Opening `index.html` straight from disk works too, but
only the first sample loads, because browsers block reading pixels from other files on disk.
The camera needs http on localhost or https.

## Files

- `index.html`: page, styles and controls
- `sketch.js`: the sorter, built on [p5.js](https://p5js.org)
- `samples/list.js`: sample pictures; add a file to `samples/` and a line here
- `samples/thumbs/`: 152px WebP thumbnails for the sample picker
- `sample-image.js`: the first sample embedded, for opening from disk

## Credits

Character drawing is borrowed from [ASCII Reef](https://github.com/a0s/ascii-reef).
