import "./helpers/env";

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { validateSubmissions } from "../src/services/partner.service";

describe("partner document submissions", () => {
  it("accept web addresses, as the upload endpoint returns them", () => {
    assert.equal(
      validateSubmissions([
        { kind: "trade-licence", url: "https://res.cloudinary.com/demo/image/upload/licence.pdf" },
        { kind: "id-proof", url: "http://localhost:9000/id.png" },
      ]),
      undefined,
    );
  });

  it("refuse anything an admin's browser would run or misread as a link", () => {
    for (const url of [
      "javascript:alert(document.cookie)",
      "JavaScript:fetch('//evil.example')",
      "data:text/html,<script>alert(1)</script>",
      "/relative/path.pdf",
      "not a url",
    ]) {
      assert.equal(
        validateSubmissions([{ kind: "id-proof", url }]),
        "Each document url must be an http(s) address",
        url,
      );
    }
  });

  it("still require a kind and a url on every document", () => {
    assert.equal(validateSubmissions([]), "At least one document is required");
    assert.equal(
      validateSubmissions([{ kind: "id-proof" }]),
      "Each document needs a kind and a url",
    );
  });
});
