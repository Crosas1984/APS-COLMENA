type IntegrationObject = Record<string, unknown>;

const canonical = (value: unknown) => String(value ?? '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9]/g, '');

const aliases: Record<string, string> = {
  planta: 'Planta', plant: 'Planta', plantcode: 'Planta',
  escenario: 'Escenario', scenario: 'Escenario', nivel: 'Escenario', vista: 'Escenario',
  maquina: 'Máquina', machine: 'Máquina', machinecode: 'Máquina',
  montaje: 'Montaje', montage: 'Montaje', setup: 'Montaje',
  codigodemontaje: 'Código de montaje', montagecode: 'Código de montaje', mountingcode: 'Código de montaje',
  referencia: 'Referencia / Ítem', item: 'Referencia / Ítem', itemcode: 'Referencia / Ítem', reference: 'Referencia / Ítem', referenceitem: 'Referencia / Ítem',
  diametro: 'Diámetro', diameter: 'Diámetro',
  espesor: 'Espesor', thickness: 'Espesor',
  fechacorte: 'Fecha corte', cutoffdate: 'Fecha corte', date: 'Fecha corte', snapshotdate: 'Fecha corte',
  horasefectivas: 'Horas efectivas', effectivehours: 'Horas efectivas', workedhours: 'Horas efectivas', hoursworked: 'Horas efectivas',
  kgproducidos: 'Kg producidos', producedkg: 'Kg producidos', kilogramsproduced: 'Kg producidos', productionkg: 'Kg producidos',
  origen: 'Origen', source: 'Origen',
};

function payloadRows(payload: unknown): IntegrationObject[] {
  if (Array.isArray(payload)) return payload.filter((row): row is IntegrationObject => Boolean(row) && typeof row === 'object');
  if (!payload || typeof payload !== 'object') return [];
  const source = payload as IntegrationObject;
  for (const key of ['data', 'records', 'rows', 'items', 'capacities']) {
    if (Array.isArray(source[key])) return payloadRows(source[key]);
  }
  return [];
}

export function parseCapacityIntegrationPayload(payload: unknown): Record<string, unknown>[] {
  return payloadRows(payload).map((row) => {
    const mapped: Record<string, unknown> = {};
    Object.entries(row).forEach(([key, value]) => {
      mapped[aliases[canonical(key)] ?? key] = value;
    });
    if (!mapped.Escenario) mapped.Escenario = 'MONTAJE';
    return mapped;
  });
}
