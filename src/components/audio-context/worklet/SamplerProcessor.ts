import { defineWorklet } from "../lib/defineWorklet";

export default await defineWorklet({
  name: 'Sampler',
  params: {
    trigger: {
      defaultValue: 0
    },
    rate: {
      defaultValue: 1
    },
    start: {
      defaultValue: 0,
      minValue: 0,
      maxValue: 1,
    },
    end: {
      defaultValue: 1,
      minValue: 0,
      maxValue: 1,
    },
    loop: {
      defaultValue: 0
    },
    gain: {
      defaultValue: 1
    },
  },
  props: {
    channels: [] as any[],
    version: 0,
  },
  context: {
    gate: 0,
    voices: [] as { pos: number, held: boolean; }[],
    source: null as any,
    sourceLength: 0,
    version: 0,
  },
  options: {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  },
  loop(outL, outR) {
    var channels = this.props.channels;
    var left: Float32Array = channels && channels[0];
    var length = left ? left.length : 0;

    // Нет файла — нечего играть; состояние не копим.
    if (!left || !length) {
      this.context.voices.length = 0;
      this.context.gate = 0;
      this.context.source = null;
      this.context.sourceLength = 0;
      this.context.version = this.props.version;
      return;
    }

    var right: Float32Array = channels[1];

    if (!right || right.length !== length)
      right = left;

    // Сменили файл (или ноду пересоздали) — это новый сэмпл:
    // позиция лупа и голоса прошлого файла не наследуются.
    // Сравниваем и версию, и сам буфер: выбор того же файла заново
    // и повторная подстановка тех же данных тоже начинают с начала.
    if (
      this.context.version !== this.props.version ||
      this.context.source !== left ||
      this.context.sourceLength !== length
    ) {
      this.context.voices.length = 0;
      this.context.source = left;
      this.context.sourceLength = length;
      this.context.version = this.props.version;
      // Новый файл — новый звук: если триггер держат, он запустит сэмпл
      // с начала, как при обычном фронте, а не молчит до отпускания.
      this.context.gate = 0;
    }

    var voices = this.context.voices;

    for (var i = 0; i < this.numFrames; i++) {
      var trigger = this.param('trigger', i);
      var rate = this.param('rate', i);
      var looped = this.param('loop', i) > .5;

      // Нормированные границы в сэмплах. from/to не зависят от того,
      // какая ручка задана больше: луп идёт по min..max.
      var a = Math.min(Math.max(this.param('start', i), 0), 1) * (length - 1);
      var b = Math.min(Math.max(this.param('end', i), 0), 1) * (length - 1);
      var from = Math.min(a, b);
      var to = Math.max(a, b);
      var span = to - from;

      var rising = trigger > .5 && this.context.gate <= .5;
      var falling = trigger <= .5 && this.context.gate > .5;
      this.context.gate = trigger;

      if (!isFinite(rate))
        rate = 0;

      // Пустой интервал (start === end) — полная тишина, голосов не остаётся.
      if (!(span > 0)) {
        voices.length = 0;
        outL[i] = 0;
        if (outR)
          outR[i] = 0;
        continue;
      }

      if (falling) {
        // С лупом отпускание глушит голоса в этом же сэмпле, без хвоста.
        // Без лупа одиночный сэмпл доигрывает до конца.
        if (looped)
          voices.length = 0;
        else
          for (var h = 0; h < voices.length; h++)
            voices[h].held = false;
      }

      // Сначала убираем голоса, которые уже не могут звучать: лимит
      // считается по реально звучащим, а не по хвостам прошлых блоков.
      for (var v = voices.length - 1; v >= 0; v--) {
        var voice = voices[v];
        var pos = voice.pos;

        if (!isFinite(pos)) {
          voices.splice(v, 1);
          continue;
        }

        // Луп идёт по кругу только у голоса, который держат с включённым лупом.
        // Отпущенный голос (или голос, у которого луп выключили) доигрывает
        // как одиночный сэмпл и не обрывается на полуноте.
        if (looped && voice.held) {
          if (pos > to || pos < from) {
            // Шаг бывает больше интервала: перенос по модулю, а не на один шаг.
            var rel = (pos - from) % span;

            if (rel < 0)
              rel += span;

            voice.pos = from + rel;
          }
        } else {
          if (pos > to || pos < from) {
            voices.splice(v, 1);
            continue;
          }

          // Нулевая скорость не даёт голосу закончиться самому —
          // после отпускания он не должен висеть вечно.
          if (!voice.held && rate === 0) {
            voices.splice(v, 1);
            continue;
          }
        }
      }

      if (rising) {
        // Предел полифонии: самый старый голос уступает место новому.
        if (voices.length >= 8)
          voices.shift();

        voices.push({ pos: rate < 0 ? to : from, held: true });
      } else if (looped && trigger > .5 && voices.length === 0) {
        // Луп включён, триггер держится, а голосов нет (например,
        // интервал только что стал непустым) — начинаем луп.
        voices.push({ pos: rate < 0 ? to : from, held: true });
      }

      var l = 0;
      var r = 0;

      for (var v = voices.length - 1; v >= 0; v--) {
        var voice = voices[v];
        var pos = voice.pos;
        var k = Math.floor(pos);
        var k2 = k + 1 < length ? k + 1 : length - 1;
        var f = pos - k;

        l += left[k] + (left[k2] - left[k]) * f;
        r += right[k] + (right[k2] - right[k]) * f;

        voice.pos = pos + rate;
      }

      var gain = this.param('gain', i);

      outL[i] = l * gain;

      if (outR)
        outR[i] = r * gain;
    }
  }
});
