import Vision
import Foundation

/// Vision 人脸关键点 → 眼睛开合度。
/// 统一使用 pointsInImage 像素坐标（两轴同比例尺），纵向跨度 / 眼宽即真实几何比例：
/// 睁眼约 0.25~0.4，闭眼趋近 0.05~0.1。
enum EyeMetrics {
    /// 眼睛开合度：上下关键点平均距离 / 眼宽（像素空间，轴向一致）
    static func openness(_ region: VNFaceLandmarkRegion2D, imageSize: CGSize) -> Double? {
        let pts = region.pointsInImage(imageSize: imageSize)
        guard pts.count >= 6 else { return nil }
        let xs = pts.map { $0.x }
        let ys = pts.map { $0.y }
        guard let minX = xs.min(), let maxX = xs.max(), maxX - minX > 2 else { return nil }
        let width = maxX - minX

        // 按 y 中位数把关键点分成上/下两簇（不依赖关键点顺序）
        let sortedY = ys.sorted()
        let n = sortedY.count
        let medianY = n % 2 == 1 ? sortedY[n / 2] : (sortedY[n / 2 - 1] + sortedY[n / 2]) / 2
        let upper = ys.filter { $0 < medianY }
        let lower = ys.filter { $0 >= medianY }
        guard !upper.isEmpty, !lower.isEmpty else { return nil }

        let upMean = upper.reduce(0, +) / Double(upper.count)
        let lowMean = lower.reduce(0, +) / Double(lower.count)
        return abs(lowMean - upMean) / width
    }

    static func median(_ values: [Double]) -> Double {
        guard !values.isEmpty else { return 0 }
        let s = values.sorted()
        let n = s.count
        return n % 2 == 1 ? s[n / 2] : (s[n / 2 - 1] + s[n / 2]) / 2
    }
}
