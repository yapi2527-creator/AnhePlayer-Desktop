/**
 * 本地二维码渲染：把文本编码为 QR 矩阵并输出 SVG 路径。
 *
 * 编码器使用 MIT 许可的 toqr（见同目录 LICENSE.toqr.md），仅在需要扫码登录时加载，
 * 不依赖网络或第三方接口；账号凭据与二维码内容只在页面内存中使用。
 */
import { toQR } from './toqr.mjs';

/** 生成 QR 矩阵（1=黑块，0=白块）；纠错等级默认 M */
export function createQrMatrix(content: string): { size: number; cells: Uint8Array } {
    const matrix = toQR(content) as Uint8Array;
    const size = Math.round(Math.sqrt(matrix.length));
    return { size, cells: matrix };
}

/** 把 QR 矩阵转为 SVG path，四周留 2 个模块的静区以保证识别率 */
export function qrMatrixToSvgPath(matrix: { size: number; cells: Uint8Array }, margin = 2): {
    viewBox: string;
    path: string;
} {
    const { size, cells } = matrix;
    const dimension = size + margin * 2;
    const parts: string[] = [];
    for (let row = 0; row < size; row++) {
        for (let col = 0; col < size; col++) {
            if (!cells[row * size + col]) continue;
            parts.push(`M${col + margin} ${row + margin}h1v1h-1z`);
        }
    }
    return { viewBox: `0 0 ${dimension} ${dimension}`, path: parts.join('') };
}
