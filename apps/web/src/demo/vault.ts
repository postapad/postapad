import type { DemoParams } from "./flags";
import type { SampleVault } from "./samples-types";
import { samplesEn } from "./samples-en";
import { samplesKo } from "./samples-ko";

/** The sample vault of the page's language. */
export const sampleVault = (p: DemoParams): SampleVault =>
  p.lang === "ko" ? samplesKo() : samplesEn();
