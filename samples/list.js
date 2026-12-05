// Sample images shown as thumbnails under "Image".
// To add one: put the file in this folder and add a line below.
// `title` is shown in the caption under the image.
//
// Thumbnails: the picker shows samples/thumbs/<same name>.webp, a 152px square
// (76px buttons, twice that for sharp screens). Without one it falls back to the
// full picture, which works but downloads the whole file just for the button.
//
// The first sample is also embedded in ../sample-image.js, so the page works when
// index.html is opened straight from disk. The others need the page served over
// http (the live site, or a local server), because browsers block reading pixels
// from files on disk.
window.SAMPLES = [
  { file: 'samples/travels-in-the-air.webp', title: 'Plate from <em>Travels in the Air</em> (1871)' },
  { file: 'samples/me.jpg', title: 'Me' },
  { file: 'samples/woman_with_a_parasol_-_madame_monet_and_her_son_1983.1.29.jpg', title: '<em>Woman with a Parasol, Madame Monet and Her Son</em>, National Gallery of Art' },
  { file: 'samples/the_woman_that_was_2009.70.109.jpg', title: '<em>The Woman That Was</em>, National Gallery of Art' },
  { file: 'samples/sadness_tristesse_1993.71.3.jpg', title: '<em>Sadness (Tristesse)</em>, National Gallery of Art' },
  { file: 'samples/privateimages05c9bf05c9bf23-c2bd-478e-bc77-483c4a51090b__900.jpg', title: 'National Gallery of Art' },
  { file: 'samples/privateimages17460917460998-060f-4e5f-80c6-394edc544a23__0.jpg', title: 'National Gallery of Art' },
  { file: 'samples/privateimagese8c488e8c4883c-1e47-4670-bfdd-1ac6cc1912b1__900.jpg', title: 'National Gallery of Art' },
  { file: 'samples/privateimagesf1308ff1308f54-b9ec-4d1f-bf19-289cbee7fabf__900.jpg', title: 'National Gallery of Art' },
  { file: 'samples/view_of_the_natural_bridge_1985.64.134.jpg', title: '<em>View of the Natural Bridge</em>, National Gallery of Art' },
  { file: 'samples/wooden_doll_-_sadie_berman_1943.8.15535.jpg', title: '<em>Wooden Doll</em>, Sadie Berman, National Gallery of Art' },
  { file: 'samples/argenteuil_1970.17.42.jpg', title: '<em>Argenteuil</em>, National Gallery of Art' },
  { file: 'samples/the_artist_s_garden_in_argenteuil_a_corner_of_the_garden_with_dahlias_1991.27.1.jpg', title: '<em>The Artist\'s Garden in Argenteuil (A Corner of the Garden with Dahlias)</em>, National Gallery of Art' },
];
