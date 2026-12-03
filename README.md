# Pixel Sorter

Animated threshold pixel sorting in the browser, built with [p5.js](https://p5js.org).

Pixels whose sort key (brightness, hue or saturation) falls inside a band get sorted along each column or row. The band drifts on its own, or you can set it with the sliders or by dragging across the image.

## Run it

Open `index.html` in a browser. No build step or server needed.

## Controls

- Drag on the image: x sets the low end of the band, y sets the high end
- Sort key: brightness, hue or saturation
- Direction: columns or rows
- Order: low to high or high to low
- Hold "original" to compare with the unsorted image
- Upload or drop your own image (scaled to fit 1000 x 800)

Keyboard: `Space` pause, `V` direction, `M` sort key, `R` order, hold `O` original.

## Files

- `index.html`: page and controls
- `sketch.js`: the sorter (counting sort per span, so it runs in realtime)
- `sample-image.js`: the sample image as a data URI, so the page works when opened from disk
- `travelsinair00flam_0077-edit.webp`: the original sample image, a plate from *Travels in the Air* (1871)
