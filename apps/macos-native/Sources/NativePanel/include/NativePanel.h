#ifndef NativePanel_h
#define NativePanel_h

/*
 * 悬浮轻提醒浮窗（CodeIsland 式）C ABI。
 * 从桌面 v1 的 FloatingPanel.m 原样复用：贴顶、可拖动、多屏跟随、
 * 收起/展开、像素机器人状态动画。macOS 原生 spike 直接复用，
 * 验证「上层换 Swift、浮窗组件零改动」的可行性。
 */

/// 注册按钮回调（均为主线程调用）。
/// on_rest: 点「立即休息」  on_close: 关闭浮窗
/// on_open_main: 打开主界面  on_skip: 跳过本轮休息
void kme_float_init(void (*on_rest)(void), void (*on_close)(void), void (*on_open_main)(void), void (*on_skip)(void));

void kme_float_show(void);
void kme_float_hide(void);

/// 有提醒时自动展开并在 8s 后收起；title/detail 传 NULL 表示不改文案。
void kme_float_pop(const char *title, const char *detail);

/// 机器人状态：0 待机 1 检测中 2 提醒 3 休息
void kme_float_set_state(int state);

/// 今日眨眼数（收起态右侧数字 + 展开态数据区）
void kme_float_set_count(int count);

/// 今日休息次数（展开态数据区）
void kme_float_set_rest_count(int count);

#endif /* NativePanel_h */
