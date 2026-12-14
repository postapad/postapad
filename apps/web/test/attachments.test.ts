// Attachment kinds (what may be opened in the browser) and the viewer address.
// Modules are imported statically: a dynamic import inside a test counts against the test timeout, and the first
// load of a large module graph takes seconds on a busy machine.
import { MemoryBackend } from "@postapad/core";
import { describe, expect, it } from "vitest";
import {
  badgeLabel,
  extensionOf,
  formatSize,
  kindOf,
  looksLikePdf,
  shouldShowChip,
  viewerTypeOf,
} from "../src/attachments/kinds";
import { uniqueNameFor } from "../src/attachments/attach";
import { TEXT_MAX_BYTES } from "../src/editor/embed/embed-policy";
import { isViewerSearch, parseViewerSearch, viewerUrl } from "../src/viewer/route";

const ID = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";

describe("attachment kinds", () => {
  it("reads the extension, case-insensitively, and none for dot files or a trailing dot", () => {
    expect(extensionOf("Photo.JPG")).toBe("jpg");
    expect(extensionOf("a.tar.gz")).toBe("gz");
    expect(extensionOf(".bashrc")).toBe("");
    expect(extensionOf("name.")).toBe("");
    expect(extensionOf("README")).toBe("");
  });

  it("opens only raster images and PDFs in the browser, with a type chosen from the name", () => {
    expect(viewerTypeOf("a.png")).toBe("image/png");
    expect(viewerTypeOf("a.JPEG")).toBe("image/jpeg");
    expect(viewerTypeOf("scan.pdf")).toBe("application/pdf");
    for (const n of [
      "x.svg",
      "x.svgz",
      "x.html",
      "x.htm",
      "x.xhtml",
      "x.mht",
      "x.js",
      "x.exe",
      "x",
      "x.txt",
    ]) {
      expect(viewerTypeOf(n)).toBeNull();
    }
    // Names that only look like images never pick up an object prototype property.
    expect(viewerTypeOf("x.constructor")).toBeNull();
    expect(viewerTypeOf("x.__proto__")).toBeNull();
  });

  it("classifies script-capable files so they are saved, never opened", () => {
    expect(kindOf("a.svg")).toBe("svg");
    expect(kindOf("a.HTML")).toBe("html");
    expect(kindOf("a.pdf")).toBe("pdf");
    expect(kindOf("a.webp")).toBe("image");
    expect(kindOf("a.zip")).toBe("archive");
    expect(kindOf("a.docx")).toBe("office");
    expect(kindOf("a.unknown")).toBe("other");
  });

  it("recognises a PDF header near the start only", () => {
    expect(looksLikePdf(new TextEncoder().encode("%PDF-1.7\n..."))).toBe(true);
    expect(looksLikePdf(new TextEncoder().encode("junk\n%PDF-1.4"))).toBe(true);
    expect(looksLikePdf(new TextEncoder().encode("<html>"))).toBe(false);
    expect(looksLikePdf(new Uint8Array(0))).toBe(false);
  });

  it("formats sizes and badges", () => {
    expect(formatSize(0)).toBe("0 B");
    expect(formatSize(1023)).toBe("1023 B");
    expect(formatSize(1536)).toBe("1.5 KB");
    expect(formatSize(50 * 1024 * 1024)).toBe("50.0 MB");
    expect(formatSize(-1)).toBe("");
    expect(badgeLabel("a.pdf")).toBe("PDF");
    expect(badgeLabel("a.jpeg")).toBe("JPEG");
    expect(badgeLabel("a.longext")).toBe("LONG");
    expect(badgeLabel("noext")).toBe("FILE");
  });
});

describe("viewer address", () => {
  it("round-trips a note id and a name with spaces, Korean and reserved characters", () => {
    for (const name of ["사진 1.png", "a&b=c#d.pdf", "x y.docx"]) {
      const url = viewerUrl("https://app.example/pad/", { noteId: ID, name });
      expect(url.startsWith("https://app.example/pad/?view=attachment")).toBe(true);
      expect(parseViewerSearch(new URL(url).search)).toEqual({ noteId: ID, name });
    }
  });

  it("rejects bad ids and bad names", () => {
    expect(parseViewerSearch(`?view=attachment&note=nope&name=a.png`)).toBeNull();
    expect(
      parseViewerSearch(`?view=attachment&note=${ID}&name=${encodeURIComponent("../a.png")}`),
    ).toBeNull();
    expect(parseViewerSearch(`?view=attachment&note=${ID}`)).toBeNull();
    expect(parseViewerSearch(`?view=other&note=${ID}&name=a.png`)).toBeNull();
    expect(isViewerSearch("?view=attachment")).toBe(true);
    expect(isViewerSearch("")).toBe(false);
  });
});

describe("which attachments are chips without being read", () => {
  it("makes binary formats, SVG and HTML chips by name", async () => {
    for (const n of ["a.png", "a.pdf", "a.zip", "a.mp4", "a.docx", "a.svg", "a.HTML", "a.htm"]) {
      expect(shouldShowChip(n, 10, "text/plain"), n).toBe(true);
    }
  });
  it("uses the stored media type and the size for names that could be text", async () => {
    expect(shouldShowChip("n.txt", 100, "text/plain")).toBe(false);
    expect(shouldShowChip("data", 100, "")).toBe(false);
    expect(shouldShowChip("data", 100, "image/png")).toBe(true);
    expect(shouldShowChip("data", 100, "text/html")).toBe(true);
    expect(shouldShowChip("n.txt", TEXT_MAX_BYTES, "text/plain")).toBe(false);
    expect(shouldShowChip("n.txt", TEXT_MAX_BYTES + 1, "text/plain")).toBe(true);
  });
});

describe("attachment names and the trash", () => {
  it("never reuses the name of a trashed attachment", async () => {
    const b = new MemoryBackend();
    await b.create(`---\nid: ${ID}\n---\nx\n`);
    await b.putBlob(ID, "a.png", new Uint8Array([1]));
    await b.trashBlob(ID, "a.png");
    const name = await uniqueNameFor(b, ID, "a.png");
    expect(name).toBe("a (2).png");
    await b.putBlob(ID, name, new Uint8Array([2]));
    expect([...(await b.getBlob(ID, "a.png"))]).toEqual([1]);
    expect([...(await b.getBlob(ID, "a (2).png"))]).toEqual([2]);
  });
});
