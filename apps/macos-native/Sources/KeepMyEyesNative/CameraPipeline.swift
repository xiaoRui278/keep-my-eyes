import AVFoundation
import Vision
import Foundation

/// 摄像头管道：AVCaptureSession 取帧 → Vision 人脸关键点 → 双眼开合度 → 眨眼状态机。
/// 与 v1 的 MediaPipe WASM 链路等价替换；自适应基线（最近样本中位数）替代手动标定。
final class CameraPipeline: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    struct FrameStats {
        let ear: Double?
        let baseline: Double
        let faceFound: Bool
        /// 检测器当前眼态（open/closed），用于界面诊断
        let eyeState: String
    }

    /// 主线程回调：每帧统计（ear 可能为 nil = 无人脸/解析失败）
    var onFrame: ((FrameStats) -> Void)?
    /// 主线程回调：完整眨眼事件
    var onBlink: ((BlinkEvent) -> Void)?
    var onError: ((String) -> Void)?

    private let session = AVCaptureSession()
    private let output = AVCaptureVideoDataOutput()
    private let queue = DispatchQueue(label: "kme.native.vision", qos: .userInitiated)
    private let detector: BlinkDetector
    private var running = false

    /// 自适应基线：最近 N 帧开合度的中位数（眨眼帧占比低，中位数天然稳健）
    private var recentEar: [Double] = []

    /// 单调时钟起点（进程级，供检测器时间戳使用；无捕获，C/Swift 闭包均安全）
    private static let startUptime = DispatchTime.now().uptimeNanoseconds

    private static func monotonicMs() -> Double {
        let now = DispatchTime.now().uptimeNanoseconds
        let start = startUptime
        // 无符号减法必须防下溢（Swift 对 UInt64 减法溢出会直接 trap）
        return now > start ? Double(now - start) / 1_000_000 : 0
    }

    override init() {
        detector = BlinkDetector(config: BlinkSensitivity.medium.config) {
            Self.monotonicMs()
        }
        super.init()
    }

    func start() {
        guard !running else { return }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            queue.async { self.setupAndRun() }
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                guard let self else { return }
                if granted {
                    self.queue.async { self.setupAndRun() }
                } else {
                    DispatchQueue.main.async { self.onError?("摄像头权限被拒绝") }
                }
            }
        default:
            DispatchQueue.main.async { self.onError?("摄像头权限未授予，请在系统设置中开启") }
        }
    }

    func stop() {
        queue.async {
            self.running = false
            self.session.stopRunning()
        }
    }

    private func setupAndRun() {
        do {
            guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front)
                ?? AVCaptureDevice.default(for: .video) else {
                DispatchQueue.main.async { self.onError?("找不到可用摄像头") }
                return
            }
            let input = try AVCaptureDeviceInput(device: device)
            session.beginConfiguration()
            session.sessionPreset = .vga640x480
            if session.canAddInput(input) { session.addInput(input) }
            output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
            output.alwaysDiscardsLateVideoFrames = true
            output.setSampleBufferDelegate(self, queue: queue)
            if session.canAddOutput(output) { session.addOutput(output) }
            session.commitConfiguration()
            session.startRunning()
            running = true
        } catch {
            DispatchQueue.main.async { self.onError?("摄像头启动失败：\(error.localizedDescription)") }
        }
    }

    // MARK: - 帧处理

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard running else { return }
        // 逐帧推理（VGA 分辨率下 Vision 开销可控）：30fps 时间分辨率可覆盖 100ms 级快速眨眼
        guard let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let imageSize = CGSize(width: CVPixelBufferGetWidth(pb), height: CVPixelBufferGetHeight(pb))

        // macOS 内置摄像头交付的帧已是正立方向——不传旋转方向，避免几何被拧歪
        let handler = VNImageRequestHandler(cvPixelBuffer: pb, orientation: .up, options: [:])
        let request = VNDetectFaceLandmarksRequest()
        do {
            try handler.perform([request])
        } catch {
            return
        }

        let eyeState = detector.eyeState
        guard let face = request.results?.first, let landmarks = face.landmarks,
              let left = landmarks.leftEye, let right = landmarks.rightEye,
              let l = EyeMetrics.openness(left, imageSize: imageSize),
              let r = EyeMetrics.openness(right, imageSize: imageSize) else {
            DispatchQueue.main.async { self.onFrame?(FrameStats(ear: nil, baseline: self.currentBaseline(), faceFound: false, eyeState: eyeState)) }
            return
        }

        let ear = (l + r) / 2
        recentEar.append(ear)
        if recentEar.count > 120 { recentEar.removeFirst(recentEar.count - 120) }
        let baseline = EyeMetrics.median(recentEar)
        detector.setOpenBaseline(baseline)

        if let event = detector.feed(ear: ear) {
            DispatchQueue.main.async { self.onBlink?(event) }
        }
        let stateAfter = detector.eyeState
        DispatchQueue.main.async { self.onFrame?(FrameStats(ear: ear, baseline: baseline, faceFound: true, eyeState: stateAfter)) }
    }

    private func currentBaseline() -> Double {
        recentEar.isEmpty ? 0 : EyeMetrics.median(recentEar)
    }
}
