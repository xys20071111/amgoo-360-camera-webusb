const DAYDREAM_SERVICE = 0xfe55;
const DAYDREAM_INPUT = "00000001-1000-1000-8000-00805f9b34fb";
const APP_BUTTON_MASK = 0x04;

export class DaydreamController {
  device = null;
  characteristic = null;
  appButtonDown = false;
  onAppButton = () => {};
  onDisconnect = () => {};

  async connect() {
    if (!navigator.bluetooth) {
      throw new Error("当前浏览器不支持 Web Bluetooth，请使用支持 Web Bluetooth 的 Chrome 并通过 HTTPS 打开页面");
    }

    const device = await navigator.bluetooth.requestDevice({
      filters: [{ name: "Daydream controller" }],
      optionalServices: [DAYDREAM_SERVICE],
    });

    device.addEventListener("gattserverdisconnected", this.handleDisconnect);
    this.device = device;

    try {
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(DAYDREAM_SERVICE);
      const characteristic = await service.getCharacteristic(DAYDREAM_INPUT);
      characteristic.addEventListener("characteristicvaluechanged", this.handleInput);
      await characteristic.startNotifications();
      this.characteristic = characteristic;
      this.appButtonDown = false;
    } catch (error) {
      device.removeEventListener("gattserverdisconnected", this.handleDisconnect);
      device.gatt.disconnect();
      this.device = null;
      throw error;
    }
  }

  disconnect() {
    if (this.device?.gatt.connected) this.device.gatt.disconnect();
    else this.clearConnection();
  }

  handleInput = (event) => {
    const report = event.target.value;
    if (report.byteLength < 19) return;

    const appButtonDown = (report.getUint8(18) & APP_BUTTON_MASK) !== 0;
    if (appButtonDown && !this.appButtonDown) this.onAppButton();
    this.appButtonDown = appButtonDown;
  };

  handleDisconnect = () => {
    this.clearConnection();
    this.onDisconnect();
  };

  clearConnection() {
    this.characteristic?.removeEventListener(
      "characteristicvaluechanged",
      this.handleInput
    );
    this.device?.removeEventListener(
      "gattserverdisconnected",
      this.handleDisconnect
    );
    this.characteristic = null;
    this.device = null;
    this.appButtonDown = false;
  }
}
