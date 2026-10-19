// WebSocket frames are transport chunks, not RFB message boundaries. Keep a
// bounded stream buffer and authorize complete messages only. Unsupported
// protocol extensions fail closed. The upstream VNC uses RFB 3.8 / None.
export class RfbDecoder {
  constructor({ maxBuffer = 128 * 1024, maxClipboard = 32 * 1024 } = {}) {
    this.buffer = Buffer.alloc(0);
    this.phase = 'version';
    this.maxBuffer = maxBuffer;
    this.maxClipboard = maxClipboard;
  }
  push(chunk) {
    if (!Buffer.isBuffer(chunk) || this.buffer.length + chunk.length > this.maxBuffer) throw new Error('RFB buffer limit');
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages = [];
    while (this.buffer.length) {
      let length;
      let input = false;
      if (this.phase === 'version') {
        length = 12;
        if (this.buffer.length < length) break;
        if (this.buffer.subarray(0, length).toString('ascii') !== 'RFB 003.008\n') throw new Error('Unsupported RFB version');
        this.phase = 'security';
      } else if (this.phase === 'security') {
        length = 1;
        if (this.buffer[0] !== 1) throw new Error('Unsupported RFB security');
        this.phase = 'init';
      } else if (this.phase === 'init') {
        length = 1;
        if (this.buffer[0] > 1) throw new Error('Invalid RFB init');
        // A viewer must never disconnect other VNC clients with exclusive init.
        this.buffer[0] = 1;
        this.phase = 'messages';
      } else {
        const type = this.buffer[0];
        switch (type) {
          case 0: length = 20; break; // SetPixelFormat
          case 2: // SetEncodings
            if (this.buffer.length < 4) return messages;
            if (this.buffer.readUInt16BE(2) > 128) throw new Error('Too many RFB encodings');
            length = 4 + 4 * this.buffer.readUInt16BE(2);
            break;
          case 3: length = 10; break; // FramebufferUpdateRequest
          case 4: length = 8; input = true; break;
          case 5:
            if (this.buffer.length < 2) return messages;
            length = (this.buffer[1] & 128) ? 7 : 6;
            input = true;
            break;
          case 6: // ClientCutText / extended clipboard
            if (this.buffer.length < 8) return messages;
            length = 8 + Math.abs(this.buffer.readInt32BE(4));
            if (length > this.maxClipboard + 8) throw new Error('Clipboard limit');
            input = true;
            break;
          case 150: length = 10; break; // EnableContinuousUpdates
          case 248: // Fence, payload bounded by the protocol
            if (this.buffer.length < 9) return messages;
            if (this.buffer[8] > 64) throw new Error('Fence limit');
            length = 9 + this.buffer[8];
            break;
          case 255:
            if (this.buffer.length < 2) return messages;
            if (this.buffer[1] !== 0) throw new Error('Unsupported QEMU extension');
            length = 12; input = true; break;
          default: throw new Error('Unsupported RFB client message');
        }
        if (this.buffer.length < length) break;
        if (type === 0 && (![8, 16, 32].includes(this.buffer[4]) || this.buffer[5] > this.buffer[4])) throw new Error('Invalid pixel format');
        if (type === 4 && this.buffer[1] > 1) throw new Error('Invalid key state');
      }
      if (this.buffer.length < length) break;
      messages.push({ data: Buffer.from(this.buffer.subarray(0, length)), input });
      this.buffer = this.buffer.subarray(length);
      if (messages.length > 256) throw new Error('Too many RFB messages');
    }
    return messages;
  }
}
