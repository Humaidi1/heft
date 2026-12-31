# heft

**Why is this file so big?** Drop in a PDF, PowerPoint, Word or Excel file and see what takes up the space. Then save a smaller copy.

**[Open it](https://heft-gilt.vercel.app)**. Files are opened in your browser tab and never uploaded.

![A 2.3 MB deck drawn as a map, where each picture's area is the space it takes](docs/map.webp)

You have a 40 MB deck and a 25 MB email limit. Every "compress PDF" site will take the file, do something to it, and hand it back. None of them tell you that one photo on slide 14 is 60% of it, or that the same logo is stored nine times.

heft shows you. The area of each tile is the space it takes, and every byte of the file is somewhere on the map.

![The same deck after slimming: 577 KB, drawn inside an outline of its old size](docs/smaller.webp)

## What it finds

| | PDF | Office |
|---|:-:|:-:|
| Pictures with far more pixels than they show | ✓ | ✓ |
| The same picture stored more than once | ✓ | ✓ |
| Photos saved as PNG | | ✓ |
| Parts you cropped out that are still in the file | | ✓ |
| Pages and edits you deleted that are still in the file | ✓ | |
| Pictures and clips nothing uses any more | ✓ | ✓ |
| Fonts embedded whole | ✓ | |
| A complete workbook behind a chart | | ✓ |

Three of those are privacy problems as much as size problems. Anyone you send the file to can undo a crop, open the workbook behind a chart, or recover a deleted page from an older version inside a PDF. heft tells you when they're there.

## What the smaller copy changes

- **Screens** resizes pictures to 150 pixels per inch, and **Printing** to 220, measured at the largest size each one is drawn. A picture used as both a thumbnail and a full slide stays big enough for the slide.
- **Archiving** leaves every pixel alone and removes only copies, leftovers and slack.
- Opaque PNGs become JPEGs only when that is less than 40% of the size, which in practice means photos.
- If a step doesn't make something smaller, the original stays.

It leaves alone anything it can't be sure about: CMYK pictures, animated images, video, sound, fonts, and pictures whose drawn size it can't work out. It won't rewrite signed or encrypted files. Cropped areas and chart workbooks are pointed out, not removed.

Your original is never modified. Look through the copy before you delete anything.

## How it was tested

Slimmed files were rendered with LibreOffice and Poppler next to their originals and compared page by page. The worst page differed by about 1 level in 255 on average. The PDF reader was run over 400 PDFs from a TeX installation: page counts agreed with qpdf on all of them, and the sizes always added up to the file.

I haven't tested against files from every program that writes PDFs. If heft gets one wrong, [open an issue](https://github.com/Humaidi1/heft/issues) and say what made it.

## Run it yourself

```sh
git clone https://github.com/Humaidi1/heft
cd heft
npm install
npm run dev
```

It's plain JavaScript with no framework. [fflate](https://github.com/101arrowz/fflate) handles zip and deflate, and [pdf-lib](https://github.com/Hopding/pdf-lib) writes PDFs.

| | |
|---|---|
| `src/read/pdf.js` | Walks a PDF's raw bytes. Libraries return the finished document, which hides the old versions this is looking for. |
| `src/read/office.js` | Follows the links inside Office files to learn who uses each picture, and how large. |
| `src/findings.js` | Decides what is worth telling you. |
| `src/slim.js` | Writes the smaller copy. |

`npm test` runs the tests. They build their own small files, so there are no fixtures to download.

## License

MIT
