// qr.js
// Helper functions for QR code generation and scanning for ZionNode peer connection
// Requires: qrcode (for generation), html5-qrcode (for scanning)

// Usage:
//   showOfferQR(node) - generates and displays QR for offer
//   scanOfferQR(node) - scans offer QR and responds, then shows answer QR
//   scanAnswerQR(node, fromNodeId) - scans answer QR and completes connection

export async function showOfferQR(node, qrElement) {
    const bundle = await node.createOfferBundle();
    const qrData = JSON.stringify(bundle);
    await QRCode.toCanvas(qrElement, qrData, { width: 256 });
    return bundle;
}

export async function scanOfferQR(node, qrRegionElement, onAnswerReady) {
    const scanner = new Html5Qrcode(qrRegionElement.id);
    return new Promise((resolve, reject) => {
        scanner.start({ facingMode: "environment" }, { fps: 10, qrbox: 250 }, async (decodedText) => {
            try {
                const offerBundle = JSON.parse(decodedText);
                const answerBundle = await node.respondToOffer(offerBundle);
                scanner.stop();
                resolve(answerBundle);
                if (onAnswerReady) onAnswerReady(answerBundle);
            } catch (e) {
                reject(e);
            }
        });
    });
}

export async function showAnswerQR(answerBundle, qrElement) {
    const qrData = JSON.stringify(answerBundle);
    await QRCode.toCanvas(qrElement, qrData, { width: 256 });
}

export async function scanAnswerQR(node, fromNodeId, qrRegionElement) {
    const scanner = new Html5Qrcode(qrRegionElement.id);
    return new Promise((resolve, reject) => {
        scanner.start({ facingMode: "environment" }, { fps: 10, qrbox: 250 }, async (decodedText) => {
            try {
                const answerBundle = JSON.parse(decodedText);
                await node.receiveAnswer(fromNodeId, answerBundle.signal);
                scanner.stop();
                resolve();
            } catch (e) {
                reject(e);
            }
        });
    });
}
