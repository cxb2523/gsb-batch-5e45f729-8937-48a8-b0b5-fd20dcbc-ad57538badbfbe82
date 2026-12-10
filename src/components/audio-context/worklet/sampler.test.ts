import { describe, expect, it, vi } from "vitest";

// Прогоняет сгенерированный исходник процессора так, как это сделал бы AudioWorklet.
const { modules, blobs } = vi.hoisted(() => ({
  modules: [] as string[],
  blobs: new Map<string, Blob>(),
}));

vi.mock('../ctx', () => ({
  ctx: {
    sampleRate: 1000,
    audioWorklet: {
      addModule: async (url: string) => {
        modules.push(await blobs.get(url)!.text());
      }
    }
  },
}));

vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
  const url = `blob:test/${blobs.size}`;
  blobs.set(url, blob as Blob);
  return url;
});
vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => { });
vi.stubGlobal('AudioWorkletNode', class { });

type Processor = {
  context: any;
  props: any;
  port: { onmessage: (e: { data: any; }) => void; };
  process(inputs: any[], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
};

const load = async (module: () => Promise<unknown>) => {
  modules.length = 0;
  await module();

  var Processor: (new () => Processor) & { parameterDescriptors: { name: string, defaultValue: number; }[]; } = null!;

  new Function('registerProcessor', 'AudioWorkletProcessor', modules[0])(
    (_name: string, cls: typeof Processor) => Processor = cls,
    class { port = { onmessage: null }; }
  );

  return () => {
    const processor = new Processor();

    // Обрабатывает блок: значения параметров по сэмплам, неуказанные — по умолчанию.
    const run = (frames: number, params: Record<string, number[] | number> = {}) => {
      const out = new Float32Array(frames);
      const parameters: Record<string, Float32Array> = {};

      for (const { name, defaultValue } of Processor.parameterDescriptors)
        parameters[name] = new Float32Array([defaultValue]);

      for (const [key, value] of Object.entries(params))
        parameters[key] = typeof value === 'number' ? new Float32Array([value]) : new Float32Array(value);

      processor.process([], [[out]], parameters);
      return [...out];
    };

    return { processor, run };
  };
};

const sampler = await load(() => import('./SamplerProcessor'));

const round = (values: number[]) => values.map(v => +v.toFixed(5));

// Значение сэмпла i равно i / 100: ожидаемый выход в позиции p — p / 100,
// так что результаты читаются прямо как позиции в сэмплах.
const ramp = (length: number) => Float32Array.from({ length }, (_, i) => i / 100);

const setSource = (processor: Processor, data: Float32Array, second?: Float32Array) => {
  processor.props.channels = [data, second ?? data];
};

// Позиции голоса после обработки блока, если он один и шагает с rate = 1.
// Округляем так же, как выход: он приходит в Float32Array.
const positions = (start: number, frames: number) => (
  round(Array.from({ length: frames }, (_, i) => (start + i) / 100))
);

describe('Sampler worklet', () => {
  it('plays a one-shot from the start on the rising edge', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(100));

    // from = 0.2 * 99 = 19.8.
    const out = run(4, { trigger: 1, start: 0.2, end: 1 });

    expect(round(out)).toEqual(positions(19.8, 4));
    expect(processor.context.voices).toHaveLength(1);
  });

  it('holds a one-shot position between blocks', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(100));

    expect(round(run(3, { trigger: 1 }))).toEqual([0, 0.01, 0.02]);
    expect(round(run(3, { trigger: 1 }))).toEqual([0.03, 0.04, 0.05]);
  });

  it('finishes a non-looped one-shot and leaves no voice behind', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(4));

    const out = run(6, { trigger: 1, loop: 0 });

    // Позиции 0..3 звучат, затем выходят за to и голос удаляется.
    expect(round(out)).toEqual([0, 0.01, 0.02, 0.03, 0, 0]);
    expect(processor.context.voices).toHaveLength(0);
  });

  it('stops instantly on trigger release while looping', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(8));

    // Отпускание происходит внутри блока (индекс 3).
    const out = run(5, {
      trigger: [1, 1, 1, 0, 0],
      loop: 1,
      start: 0,
      end: 1,
    });

    expect(round(out)).toEqual([0, 0.01, 0.02, 0, 0]);
    expect(processor.context.voices).toHaveLength(0);
  });

  it('does not tail off after release in a later block while looping', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(8));

    run(3, { trigger: 1, loop: 1 });
    const out = run(3, { trigger: 0, loop: 1 });

    expect(out).toEqual([0, 0, 0]);
    expect(processor.context.voices).toHaveLength(0);
  });

  it('loops between start and end when start is after end', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(10));

    // from = 1.8, to = 7.2, span = 5.4: луп идёт по min..max в любом порядке ручек.
    const out = run(8, {
      trigger: 1,
      loop: 1,
      start: 0.8,
      end: 0.2,
    });

    // Позиции 1.8..6.8, затем 7.8 переносится в 2.4 и луп продолжается.
    expect(round(out)).toEqual([0.018, 0.028, 0.038, 0.048, 0.058, 0.068, 0.024, 0.034]);

    const voice = processor.context.voices[0];
    expect(voice.pos).toBeGreaterThan(1.8);
    expect(voice.pos).toBeLessThan(7.2);
  });

  it('wraps a loop that runs past the end back to the start', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(10));

    // from = 0, to = 0.3 * 9 = 2.7.
    const out = run(6, { trigger: 1, loop: 1, start: 0, end: 0.3 });

    expect(round(out)).toEqual([0, 0.01, 0.02, 0.003, 0.013, 0.023]);
  });

  it('is silent when the interval is empty', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(8));

    const out = run(4, { trigger: 1, loop: 1, start: 0.5, end: 0.5 });

    expect(out).toEqual([0, 0, 0, 0]);
    expect(processor.context.voices).toHaveLength(0);
  });

  it('wraps by modulo for a step larger than the loop interval (no NaN)', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(8));

    // from = 0.875, to = 1.875, span = 1, rate = 4.
    const out = run(8, { trigger: 1, loop: 1, start: 0.125, end: 0.125 + 1 / 7, rate: 4 });

    for (const v of out)
      expect(Number.isFinite(v)).toBe(true);

    expect(processor.context.voices).toHaveLength(1);
    expect(Number.isFinite(processor.context.voices[0].pos)).toBe(true);
  });

  it('plays backwards with a negative rate', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(10));

    // Старт с to = 9: 0.09, 0.08, 0.07, 0.06.
    const out = run(4, { trigger: 1, rate: -1, start: 0, end: 1 });

    expect(round(out)).toEqual([0.09, 0.08, 0.07, 0.06]);
  });

  it('caps the number of simultaneous voices at 8', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(100));

    // Девять фронтов, по одному каждые два сэмпла; голоса идут вперёд с rate = 1.
    const trigger = Array.from({ length: 18 }, (_, i) => (i % 2 === 0 ? 1 : 0));
    run(trigger.length, { trigger, loop: 0, rate: 1 });

    expect(processor.context.voices).toHaveLength(8);

    // Самый старый голос (фронт на сэмпле 0) уступил место новому: его позиция
    // была бы больше, а самый старый из оставшихся к концу блока дошёл до 16.
    const maxPos = Math.max(...processor.context.voices.map((v: any) => v.pos));
    expect(maxPos).toBe(16);
  });

  it('keeps one voice per quick press and does not stack extras beyond the cap', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(100));

    // Много коротких нажатий внутри одного блока: число голосов не «гуляет»
    // и никогда не превышает предел.
    const trigger = Array.from({ length: 40 }, (_, i) => (i % 4 < 2 ? 1 : 0));
    const out = run(trigger.length, { trigger, loop: 0, rate: 1 });

    expect(processor.context.voices.length).toBeLessThanOrEqual(8);
    expect(processor.context.voices.length).toBeGreaterThan(0);
    for (const v of out)
      expect(Number.isFinite(v)).toBe(true);
  });

  it('does not leak voices after hundreds of trigger and loop toggles', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(10));

    for (let k = 0; k < 300; k++) {
      run(2, { trigger: 1, loop: k % 2 });
      run(2, { trigger: 0, loop: k % 2 });
    }

    expect(processor.context.voices).toHaveLength(0);
    expect(processor.context.gate).toBe(0);
  });

  it('keeps loop positions inside the interval over a long run', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(100));

    // from = 0.4 * 99 = 39.6, to = 0.6 * 99 = 59.4.
    const from = 0.4 * 99;
    const to = 0.6 * 99;

    run(3, { trigger: 1, loop: 1, start: 0.4, end: 0.6 });

    for (let k = 0; k < 400; k++) {
      run(4, { trigger: 1, loop: 1, start: 0.4, end: 0.6, rate: 1.5 });

      expect(processor.context.voices).toHaveLength(1);
      const voice = processor.context.voices[0];
      // После рендера позиция может уйти на один шаг за to — её перенесёт
      // следующий сэмпл, поэтому она не накапливается.
      expect(voice.pos).toBeGreaterThanOrEqual(from);
      expect(voice.pos).toBeLessThanOrEqual(to + 1.5);
    }
  });

  it('resets voices and loop position when the source changes', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(10));

    run(2, { trigger: 1, loop: 1, start: 0.5, end: 1 });

    // Другой буфер той же длины — это новый сэмпл.
    const second = ramp(10).map(v => v + 1);
    processor.props.version++;
    setSource(processor, second);

    const out = run(2, { trigger: 1, loop: 1, start: 0.5, end: 1 });

    expect(processor.context.voices).toHaveLength(1);
    // Новый файл начинается с from = 4.5, а не с остатка прошлого.
    expect(round(out)).toEqual([1.045, 1.055]);
  });

  it('restarts from the start even when the same file is selected again', () => {
    const { processor, run } = sampler();
    const data = ramp(10);
    setSource(processor, data);

    run(2, { trigger: 1, loop: 1, start: 0.5, end: 1 });

    // Тот же буфер, но новая версия источника: выбор файла заново.
    processor.props.version++;
    setSource(processor, data);

    const out = run(2, { trigger: 1, loop: 1, start: 0.5, end: 1 });

    expect(round(out)).toEqual([0.045, 0.055]);
  });

  it('starts a new file immediately even while the trigger stays held', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(10));

    // Триггер уже нажат, новый файл приходит между блоками.
    run(2, { trigger: 1, loop: 1, start: 0.5, end: 1 });

    processor.props.version++;
    setSource(processor, ramp(10).map(v => v + 1));

    const out = run(2, { trigger: 1, loop: 1, start: 0.5, end: 1 });

    // Не молчит до отпускания: сэмпл стартует с from нового файла.
    expect(round(out)).toEqual([1.045, 1.055]);
    expect(processor.context.voices).toHaveLength(1);
  });

  it('resets state on [RESET] (worklet returned to the pool)', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(10));

    run(2, { trigger: 1, loop: 1, start: 0.5, end: 1 });
    processor.port.onmessage({ data: '[RESET]' });

    expect(processor.context.voices).toHaveLength(0);
    expect(processor.context.gate).toBe(0);
    expect(processor.context.source).toBe(null);
    expect(processor.context.sourceLength).toBe(0);
  });

  it('clears state when the source disappears between blocks', () => {
    const { processor, run } = sampler();
    setSource(processor, ramp(10));

    run(2, { trigger: 1, loop: 1, start: 0.5, end: 1 });

    processor.props.channels = [];

    const out = run(2, { trigger: 1, loop: 1, start: 0.5, end: 1 });

    expect(out).toEqual([0, 0]);
    expect(processor.context.voices).toHaveLength(0);
  });
});
