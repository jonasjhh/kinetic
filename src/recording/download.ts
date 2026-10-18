/** Offers a recording to the user as a .kinetic file download. */
export function downloadRecording(buffer: ArrayBuffer): void {
  const url = URL.createObjectURL(new Blob([buffer]));
  const a = document.createElement("a");
  a.href = url;
  a.download = `kinetic-pass-${new Date().toISOString().replace(/[:.]/g, "-")}.kinetic`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
