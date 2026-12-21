/* Generated from replicate.com on 2026-12-20. Used for offline validation, the mock provider and default pricing. */

import fx0 from "./bytedance__seedance-1-lite.json";
import fx1 from "./bytedance__seedance-1-pro.json";
import fx2 from "./bytedance__seedance-2.0-fast.json";
import fx3 from "./bytedance__seedance-2.0.json";
import fx4 from "./bytedance__seedance-2.5.json";
import fx5 from "./bytedance__seedream-4.5.json";
import fx6 from "./bytedance__seedream-4.json";
import fx7 from "./google__gemini-3-pro.json";
import fx8 from "./google__lyria-2.json";
import fx9 from "./minimax__speech-2.6-hd.json";
import fx10 from "./openai__gpt-4.1.json";
import fx11 from "./openai__whisper.json";
import fx12 from "./resemble-ai__chatterbox.json";
import fx13 from "./stability-ai__stable-audio-2.5.json";

export interface ModelFixture {
  model: string;
  retrieved_at: string;
  source: string;
  input_schema: unknown;
  output_schema: unknown;
  billing: unknown;
}

export const FIXTURES: ModelFixture[] = [
  fx0,
  fx1,
  fx2,
  fx3,
  fx4,
  fx5,
  fx6,
  fx7,
  fx8,
  fx9,
  fx10,
  fx11,
  fx12,
  fx13,
] as unknown as ModelFixture[];

export function fixtureFor(model: string): ModelFixture | undefined {
  const base = model.split(":")[0];
  return FIXTURES.find((f) => f.model === base);
}
