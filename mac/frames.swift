import AVFoundation
import AppKit
import CoreImage

// Decode the original track at build time so startup needs no WebKit media session.
let dir = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let asset = AVURLAsset(url: dir.appendingPathComponent("ink.mp4"))
let reader = try AVAssetReader(asset: asset)
let track = asset.tracks(withMediaType: .video)[0]
let output = AVAssetReaderTrackOutput(track: track, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
reader.add(output)
precondition(reader.startReading())
let context = CIContext(options: [.useSoftwareRenderer: true])
var times: [Double] = []
while let sample = output.copyNextSampleBuffer() {
    try autoreleasepool {
        let image = CIImage(cvPixelBuffer: CMSampleBufferGetImageBuffer(sample)!).transformed(by: CGAffineTransform(scaleX: 0.5, y: 0.5))
        let bitmap = NSBitmapImageRep(cgImage: context.createCGImage(image, from: image.extent)!)
        let jpeg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.96])!
        try jpeg.write(to: dir.appendingPathComponent("ink-\(times.count).jpg"))
        times.append(CMSampleBufferGetPresentationTimeStamp(sample).seconds * 1000)
    }
}
precondition(reader.status == .completed && times.count == 94)
let timing = try JSONSerialization.data(withJSONObject: ["times": times, "duration": asset.duration.seconds * 1000])
try ("const film = " + String(decoding: timing, as: UTF8.self) + ";\n").write(to: dir.appendingPathComponent("film.js"), atomically: true, encoding: .utf8)
print("Decoded \(times.count) frames; duration \(asset.duration.seconds)s")
