import { extractRawText } from 'mammoth/mammoth.browser';

const worker = self as unknown as DedicatedWorkerGlobalScope;

worker.onmessage = async ({ data: arrayBuffer }: MessageEvent<ArrayBuffer>) => {
  try {
    const { value } = await extractRawText({ arrayBuffer });
    const paragraphs = value.split('\n').map((line) => line.trim()).filter(Boolean).map((text) => ({
      text,
      headingLevel: text.length < 80 && !/[。，,.；;]$/.test(text) ? 1 : 0,
    }));
    const bytes = new TextEncoder().encode(JSON.stringify(paragraphs, null, 2)).buffer;
    worker.postMessage({ bytes, paragraphs: paragraphs.length }, [bytes]);
  } catch (error) {
    worker.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
