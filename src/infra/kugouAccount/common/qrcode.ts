import qrcode from 'qrcode-generator';

export interface IKugouQrSvg {
    size: number;
    path: string;
}

/** 将登录二维码内容编码为 SVG path（含 2 格静区）。 */
export function createQrSvg(content: string): IKugouQrSvg {
    const qr = qrcode(0, 'M');
    qr.addData(content, 'Byte');
    qr.make();
    const count = qr.getModuleCount();
    const margin = 2;
    const size = count + margin * 2;
    let path = '';
    for (let row = 0; row < count; row++) {
        for (let col = 0; col < count; col++) {
            if (qr.isDark(row, col)) {
                path += `M${col + margin} ${row + margin}h1v1h-1z`;
            }
        }
    }
    return { size, path };
}
