import { describe, expect, it } from "vitest";
import { BlinkDetector, tallyBlinks } from "./detector";
import {
  BLINK_SENSITIVITY_PRESETS,
  DEFAULT_BLINK_CONFIG,
  DEFAULT_BLINK_SENSITIVITY,
} from "./types";

/** 可控时钟 */
function makeClock() {
  let t = 0;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("BlinkDetector 迟滞状态机", () => {
  const cfg = DEFAULT_BLINK_CONFIG;

  function makeDetector(clock = makeClock(), baseline = 0.3) {
    return new BlinkDetector(cfg, baseline, "training", clock.now);
  }

  it("完整眨眼：闭 0.10（ trough 0.03）→ 恢复 0.20，产出 complete 事件", () => {
    const clock = makeClock();
    const d = makeDetector(clock);
    expect(d.feed(0.30)).toBeNull(); // 睁眼
    clock.advance(50);
    expect(d.feed(0.10)).toBeNull(); // 进入闭眼
    clock.advance(60);
    expect(d.feed(0.03)).toBeNull(); // trough 更新
    clock.advance(150); // 总闭眼 210ms
    const ev = d.feed(0.20); // 恢复
    expect(ev).not.toBeNull();
    expect(ev!.quality).toBe("complete");
    expect(ev!.durationMs).toBe(210);
    // coverage = 1 - 0.03/0.3 = 0.9
    expect(ev!.coverage).toBeCloseTo(0.9, 5);
    expect(ev!.isLong).toBe(false);
    expect(ev!.source).toBe("training");
  });

  it("半眨：trough 0.10 → coverage 0.667 → incomplete", () => {
    const clock = makeClock();
    const d = makeDetector(clock);
    d.feed(0.30);
    clock.advance(10);
    d.feed(0.10);
    clock.advance(200);
    const ev = d.feed(0.20);
    expect(ev!.quality).toBe("incomplete");
    expect(ev!.coverage).toBeCloseTo(1 - 0.1 / 0.3, 5);
  });

  it("时长抖动 60ms：恢复时被过滤（无事件）", () => {
    const clock = makeClock();
    const d = makeDetector(clock);
    d.feed(0.30);
    clock.advance(10);
    d.feed(0.05);
    clock.advance(60);
    expect(d.feed(0.20)).toBeNull();
    expect(d.eyeState).toBe("open");
  });

  it("long 标注：闭眼 ≥1s → isLong true", () => {
    const clock = makeClock();
    const d = makeDetector(clock);
    d.feed(0.30);
    clock.advance(10);
    d.feed(0.02);
    clock.advance(1200);
    const ev = d.feed(0.20);
    expect(ev!.isLong).toBe(true);
    expect(ev!.quality).toBe("complete");
  });

  it("迟滞：闭眼阈值下进入，但 EAR 回到 0.5×基线（< open 0.6）不恢复", () => {
    const clock = makeClock();
    const d = makeDetector(clock);
    d.feed(0.30);
    clock.advance(10);
    d.feed(0.10);
    clock.advance(200);
    expect(d.feed(0.15)).toBeNull(); // 0.5×0.3=0.15，低于 open 阈值仍闭眼
    expect(d.eyeState).toBe("closed");
  });

  it("未标定基线兜底 0.3：close 阈值 0.135 触发", () => {
    const clock = makeClock();
    const d = new BlinkDetector(cfg, 0, "monitor", clock.now);
    d.feed(0.5);
    clock.advance(10);
    expect(d.feed(0.14)).toBeNull(); // < 0.135? 0.14 > 0.135 → 不触发
    expect(d.eyeState).toBe("open");
    clock.advance(10);
    d.feed(0.12); // < 0.135 → 闭眼
    expect(d.eyeState).toBe("closed");
  });

  it("setOpenBaseline 后阈值跟随新基线", () => {
    const clock = makeClock();
    const d = makeDetector(clock, 0.3);
    d.setOpenBaseline(0.4);
    d.feed(0.4);
    clock.advance(10);
    expect(d.feed(0.17)).toBeNull(); // 0.17 > 0.45×0.4=0.18? 0.17<0.18 → 闭眼
    expect(d.eyeState).toBe("closed");
  });
});

describe("灵敏度档位预设", () => {
  it("默认档位是 medium，且 DEFAULT_BLINK_CONFIG 等同 medium 预设", () => {
    expect(DEFAULT_BLINK_SENSITIVITY).toBe("medium");
    expect(DEFAULT_BLINK_CONFIG).toEqual(BLINK_SENSITIVITY_PRESETS.medium);
  });

  it("三档判定阈值单调：低更保守（阈值低/时长长），高更灵敏（阈值高/时长短）", () => {
    const { low, medium, high } = BLINK_SENSITIVITY_PRESETS;
    expect(low.earCloseThreshold).toBeLessThan(medium.earCloseThreshold);
    expect(medium.earCloseThreshold).toBeLessThan(high.earCloseThreshold);
    expect(low.earOpenThreshold).toBeLessThan(medium.earOpenThreshold);
    expect(medium.earOpenThreshold).toBeLessThan(high.earOpenThreshold);
    expect(low.minCloseDurationMs).toBeGreaterThan(medium.minCloseDurationMs);
    expect(medium.minCloseDurationMs).toBeGreaterThan(high.minCloseDurationMs);
    // 迟滞区间恒定为开眼阈值 > 闭眼阈值（避免抖动来回跳态）
    for (const cfg of [low, medium, high]) {
      expect(cfg.earOpenThreshold).toBeGreaterThan(cfg.earCloseThreshold);
      expect(cfg.earCloseThreshold).toBeGreaterThan(0);
      expect(cfg.earCloseThreshold).toBeLessThan(1);
    }
  });

  it("同一轻微闭眼幅度：high 能触发判定，low 不触发", () => {
    // ear=0.15、基线 0.3 → 比值 0.5；low 阈值 0.32（不触发），high 阈值 0.58（触发）
    const mk = (preset: keyof typeof BLINK_SENSITIVITY_PRESETS) => {
      const clock = makeClock();
      return { d: new BlinkDetector(BLINK_SENSITIVITY_PRESETS[preset], 0.3, "monitor", clock.now), clock };
    };
    const low = mk("low");
    low.d.feed(0.3);
    low.clock.advance(10);
    low.d.feed(0.15);
    expect(low.d.eyeState).toBe("open"); // 0.5 > 0.32 → 不闭眼

    const high = mk("high");
    high.d.feed(0.3);
    high.clock.advance(10);
    high.d.feed(0.15);
    expect(high.d.eyeState).toBe("closed"); // 0.5 < 0.58 → 闭眼
  });

  it("setConfig 热更新：切到高灵敏度后，同一幅度从漏检变为检出，且状态机已重置", () => {
    const clock = makeClock();
    const d = new BlinkDetector(BLINK_SENSITIVITY_PRESETS.low, 0.3, "monitor", clock.now);
    d.feed(0.3);
    clock.advance(10);
    d.feed(0.15);
    expect(d.eyeState).toBe("open"); // low 下漏检

    d.setConfig(BLINK_SENSITIVITY_PRESETS.high);
    expect(d.eyeState).toBe("open"); // setConfig 重置状态机
    d.feed(0.3);
    clock.advance(10);
    d.feed(0.15);
    expect(d.eyeState).toBe("closed"); // high 下检出
  });
});

describe("tallyBlinks source 分档", () => {
  const mk = (source: any, quality: any, isLong = false) => ({
    timestamp: 0,
    durationMs: 200,
    coverage: 0.9,
    quality,
    isLong,
    source,
  });

  it("按 source 过滤，不跨档混算", () => {
    const events = [
      mk("training", "complete"),
      mk("training", "incomplete"),
      mk("overlay", "complete"),
      mk("monitor", "complete"),
    ];
    const t = tallyBlinks(events, "training");
    expect(t.total).toBe(2);
    expect(t.complete).toBe(1);
    expect(t.incomplete).toBe(1);
    expect(t.completeRatio).toBeCloseTo(0.5);
  });

  it("不传 source 统计全量；long 独立计数", () => {
    const events = [mk("training", "complete", true), mk("overlay", "complete", true), mk("overlay", "incomplete")];
    const t = tallyBlinks(events);
    expect(t.total).toBe(3);
    expect(t.long).toBe(2);
    expect(t.completeRatio).toBeCloseTo(2 / 3);
  });

  it("空集 → 全零，completeRatio 0（非 NaN）", () => {
    const t = tallyBlinks([]);
    expect(t.total).toBe(0);
    expect(t.completeRatio).toBe(0);
  });
});
