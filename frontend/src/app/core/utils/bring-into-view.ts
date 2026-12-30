import { ElementRef } from '@angular/core';

/** Trae un aviso a la vista si quedó fuera de la pantalla; si ya se ve, no mueve
 *  nada. El margen con la barra de abajo lo pone scroll-margin en el estilo. */
export function bringIntoView(notice: ElementRef<HTMLElement> | undefined): void {
  // no existe en jsdom, donde corren los tests
  notice?.nativeElement.scrollIntoView?.({ block: 'nearest' });
}
