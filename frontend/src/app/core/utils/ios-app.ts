/** Es la app instalada en el inicio de un iPhone o iPad. `navigator.standalone`
 *  existe solo en iOS: en una pestaña de Safari es false. */
export function isIosInstalledApp(): boolean {
  return (navigator as Navigator & { standalone?: boolean }).standalone === true;
}
