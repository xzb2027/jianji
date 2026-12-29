// 窗口几何的可见性校验。
//
// 保存几何时，最小化窗口的 (-32000, -32000) 之类的哨兵坐标、以及多显示器布局变化后
// 落在所有屏幕之外的位置，都不能在下次启动时直接套用，否则任务栏有图标却看不到窗口。
// 本模块只做纯几何判断（不依赖 Tauri），便于单元测试。

/// 粗略的窗口标题栏高度（逻辑坐标）；只要求标题栏所在的上沿有一条可见即可拖动。
const TITLE_BAR_HEIGHT: i32 = 40;
/// 标题栏至少要有这么宽落在显示器内，才认为用户能抓得住窗口。
const MIN_VISIBLE_TITLE_WIDTH: i32 = 80;
/// 标题栏带至少要有这么高落在显示器内。
const MIN_VISIBLE_TITLE_HEIGHT: i32 = 20;

/// 坐标是否落在"看起来像正常窗口位置"的范围内。
///
/// 仅凭数值范围无法判断多显示器布局：副屏完全可以在主屏左侧（负坐标）或右侧。
/// 这个函数用于过滤最小化哨兵值与明显异常的大坐标；是否真的可见还要看 `window_visible_on_monitors`。
pub fn sane_window_pos(x: i32, y: i32) -> bool {
    // 正常多显示器布局的坐标很少低于 -10000 或高于 30000；
    // -32000 这个最小化哨兵值会被明确排除。
    x > -10000 && y > -10000 && x < 30000 && y < 30000
}

fn overlap(a_start: i32, a_end: i32, b_start: i32, b_end: i32) -> i32 {
    a_end.min(b_end) - a_start.max(b_start)
}

/// 保存的窗口矩形 `(x, y, width, height)` 是否在任一显示器上有可抓取的可见部分。
///
/// `monitors` 是各显示器的物理矩形 `(x, y, width, height)`，允许负坐标（左侧/上方的副屏）。
/// 判定口径：窗口顶部 `min(height, 40)` 的标题栏带与某显示器纵向重叠 ≥ 20px，且横向重叠
/// ≥ `min(width, 80)`px。这样只露出一条边的窗口会被拒绝，而完全位于副屏上的窗口会被接受。
pub fn window_visible_on_monitors(x: i32, y: i32, width: i32, height: i32, monitors: &[(i32, i32, i32, i32)]) -> bool {
    if width <= 0 || height <= 0 || monitors.is_empty() {
        return false;
    }
    let need_x = width.min(MIN_VISIBLE_TITLE_WIDTH);
    let band = height.min(TITLE_BAR_HEIGHT);
    let need_y = band.min(MIN_VISIBLE_TITLE_HEIGHT);
    monitors.iter().any(|&(mx, my, mw, mh)| {
        if mw <= 0 || mh <= 0 {
            return false;
        }
        let overlap_x = overlap(x, x.saturating_add(width), mx, mx.saturating_add(mw));
        let overlap_y = overlap(y, y.saturating_add(band), my, my.saturating_add(mh));
        overlap_x >= need_x && overlap_y >= need_y
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PRIMARY: (i32, i32, i32, i32) = (0, 0, 1920, 1080);
    const LEFT_SECONDARY: (i32, i32, i32, i32) = (-1920, 0, 1920, 1080);
    const RIGHT_SECONDARY: (i32, i32, i32, i32) = (1920, 0, 1920, 1080);

    #[test]
    fn rejects_minimized_sentinel() {
        assert!(!sane_window_pos(-32000, -32000));
        assert!(!sane_window_pos(-32000, 100));
        assert!(!sane_window_pos(100, -32000));
    }

    #[test]
    fn accepts_normal_and_secondary_monitor_positions() {
        assert!(sane_window_pos(0, 0));
        assert!(sane_window_pos(100, 200));
        assert!(sane_window_pos(-1920, 0)); // 副屏在左
        assert!(sane_window_pos(1920, 0)); // 副屏在右
        assert!(sane_window_pos(-3840, 1080));
    }

    #[test]
    fn rejects_extreme_positions() {
        assert!(!sane_window_pos(50000, 0));
        assert!(!sane_window_pos(0, -50000));
        assert!(!sane_window_pos(32000, 32000));
    }

    #[test]
    fn top_left_origin_is_visible() {
        // (0, 0) 是主屏左上角的合法位置，不能当成"未设置"。
        assert!(window_visible_on_monitors(0, 0, 1200, 800, &[PRIMARY]));
    }

    #[test]
    fn negative_coordinates_on_left_secondary_are_visible() {
        assert!(window_visible_on_monitors(-1920, 0, 1200, 800, &[PRIMARY, LEFT_SECONDARY]));
        // 即使只枚举到左侧副屏（主屏在右侧），负坐标也合法。
        let main_on_right = (0, 0, 1920, 1080);
        assert!(window_visible_on_monitors(-1200, 100, 1200, 800, &[(main_on_right.0 - 1920, 0, 1920, 1080), main_on_right]));
    }

    #[test]
    fn right_secondary_is_visible() {
        assert!(window_visible_on_monitors(2000, 100, 1200, 800, &[PRIMARY, RIGHT_SECONDARY]));
    }

    #[test]
    fn position_on_a_removed_secondary_is_rejected() {
        // 上次在副屏上；这次只剩主屏 → 不能把窗口放到屏幕外。
        assert!(!window_visible_on_monitors(-1920, 0, 1200, 800, &[PRIMARY]));
        assert!(!window_visible_on_monitors(2000, 100, 1200, 800, &[PRIMARY]));
    }

    #[test]
    fn sliver_of_window_on_screen_is_rejected() {
        // 只露出 79px 宽，抓不住；露出 80px 才接受。
        assert!(!window_visible_on_monitors(-1121, 0, 1200, 800, &[PRIMARY]));
        assert!(window_visible_on_monitors(-1120, 0, 1200, 800, &[PRIMARY]));
        // 窗口在屏幕上方，标题栏完全不可见。
        assert!(!window_visible_on_monitors(100, -800, 1200, 800, &[PRIMARY]));
        assert!(!window_visible_on_monitors(100, -30, 1200, 800, &[PRIMARY]));
        assert!(window_visible_on_monitors(100, -20, 1200, 800, &[PRIMARY]));
        assert!(!window_visible_on_monitors(3000, 100, 1200, 800, &[PRIMARY]));
    }

    #[test]
    fn window_partially_below_taskbar_area_is_still_visible() {
        // 标题栏在上沿可见就行，窗口下沿超出屏幕不算异常。
        assert!(window_visible_on_monitors(100, 600, 1200, 1200, &[PRIMARY]));
        assert!(window_visible_on_monitors(100, 1040, 1200, 800, &[PRIMARY]));
    }

    #[test]
    fn zero_or_negative_size_and_empty_monitor_list_are_rejected() {
        assert!(!window_visible_on_monitors(0, 0, 0, 800, &[PRIMARY]));
        assert!(!window_visible_on_monitors(0, 0, 1200, 0, &[PRIMARY]));
        assert!(!window_visible_on_monitors(0, 0, 1200, 800, &[]));
        assert!(!window_visible_on_monitors(0, 0, 1200, 800, &[(0, 0, 0, 0)]));
    }

    #[test]
    fn wide_span_across_two_monitors_is_visible() {
        // 窗口横跨主屏与右侧副屏的接缝，两个显示器各露出一部分 → 可见。
        assert!(window_visible_on_monitors(1500, 100, 1200, 800, &[PRIMARY, RIGHT_SECONDARY]));
    }
}
