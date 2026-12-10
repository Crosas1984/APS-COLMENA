import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import * as XLSX from 'xlsx';
import { masterDefinitions, type MasterDefinition, type MasterKey } from './masters';
import { plantCatalog } from './data';
import { loadMasterState, saveMasterState, supabaseConfigured } from './supabase';
import { parseCapacityIntegrationPayload, parseReferenceIntegrationPayload } from './capacityIntegration';

type RecordItem = Record<string, any> & { __blocked?: boolean };
type DeleteRequest = { masterKey: MasterKey; originalIndex: number; record: RecordItem };
const statusOptions = ['Activo', 'Inactivo'];
const mastersStorageKey = 'aps-colmena-master-records-v1';
function ActionGlyph({ type }: { type: 'edit' | 'duplicate' | 'block' | 'unlock' | 'delete' }) {
  if (type === 'edit') return <svg className="action-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16.5-.8 4.3 4.3-.8L19.8 7.7a2.2 2.2 0 0 0-3.1-3.1L4 16.5Z" /><path d="m14.8 6.2 3.1 3.1M3.5 20.5l3.8-.7" /></svg>;
  if (type === 'duplicate') return <svg className="action-glyph" viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="11" height="11" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></svg>;
  if (type === 'delete') return <svg className="action-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M9 7V4h6v3m-8 0 1 13h6l1-13M10 11v5m4-5v5" /></svg>;
  return <svg className="action-glyph" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="10" rx="2" /><path d={type === 'unlock' ? 'M8 10V7a4 4 0 0 1 7.5-1.8' : 'M8 10V7a4 4 0 0 1 8 0v3'} /></svg>;
}
function parseThicknessMil(value: unknown) {
  const text = String(value ?? '').trim().replace(',', '.');
  const number = Number(text.replace(/[^0-9.-]/g, ''));
  if (!Number.isFinite(number)) return NaN;
  return /[\"]|pulg/i.test(text) && Math.abs(number) < 1 ? number * 1000 : number;
}
function normalizeIdentity(value: unknown) { return String(value ?? '').trim().replace(/\s+/g, ' ').toUpperCase(); }
function parseDecimalValue(value: unknown) {
  const text = String(value ?? '').trim().replace(/\s/g, '');
  if (!text) return NaN;
  const normalized = text.includes(',') && text.includes('.')
    ? text.lastIndexOf(',') > text.lastIndexOf('.') ? text.replace(/\./g, '').replace(',', '.') : text.replace(/,/g, '')
    : text.replace(',', '.');
  return Number(normalized.replace(/[^0-9.-]/g, ''));
}
function normalizeCapacityDate(value: unknown) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  const text = String(value ?? '').trim();
  if (!text) return '';
  const serial = Number(text.replace(',', '.'));
  if (Number.isFinite(serial) && serial >= 20000 && serial <= 100000) {
    const date = new Date(Date.UTC(1899, 11, 30) + serial * 86400000);
    if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
  }
  return text;
}
function thicknessCode(value: unknown) {
  const inches = Number(String(value ?? '').trim().replace(',', '.').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(inches) && inches > 0 ? `ESP-${Math.round(inches * 1000).toString().padStart(3, '0')}` : '';
}
function getRecordIdentity(masterKey: MasterKey, identityField: string, record: RecordItem) {
  if (masterKey === 'capacities') return [record.Planta, record.Escenario, record.Máquina, record['Código de montaje'] || record.Montaje, record['Referencia / Ítem'], record.Diámetro, record.Espesor, record['Fecha corte']].map(normalizeIdentity).join('|');
  if (masterKey === 'products') return normalizeIdentity(record['Código item'] || record.Referencia);
  if (masterKey === 'itemMappings') return [record.Planta, record['Código item'] || record.Referencia, record.Proceso, record.Máquina, record['Código de montaje'] || record.Montaje, record.Diámetro, record.Espesor].map(normalizeIdentity).join('|');
  return masterKey === 'montages'
    ? [record.Planta, record.Proceso, record.Máquina, record.Montaje, record.Espesor, record['Tipo de laminado']].map(normalizeIdentity).join('|')
    : normalizeIdentity(record[identityField]);
}
function thicknessNumber(record: RecordItem, masterKey: MasterKey) {
  const value = masterKey === 'thicknesses' ? record['Espesor (in)'] : record.Espesor;
  const number = Number(String(value ?? '').replace(',', '.').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(number) ? number : Number.POSITIVE_INFINITY;
}
function montageNumber(record: RecordItem) {
  const text = String(record.Montaje ?? '').replace(',', '.');
  const fraction = text.match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
  if (fraction) return Number(fraction[1]) / Number(fraction[2]);
  const number = Number(text.match(/\d+(?:\.\d+)?/)?.[0] ?? '');
  return Number.isFinite(number) ? number : Number.POSITIVE_INFINITY;
}
function normalizeRecord(record: RecordItem, masterKey?: MasterKey): RecordItem {
  const next: RecordItem = 'Estado' in record
    ? { ...record, Estado: record.Estado === 'Inactivo' ? 'Inactivo' : 'Activo' }
    : { ...record };
  if (masterKey === 'montages' && !next.Planta) {
    const defaults: Record<string, { Planta: string; Proceso: string; Máquina: string }> = {
      'M-3N': { Planta: '301', Proceso: 'Formado', Máquina: 'YODER 1' },
    };
    Object.assign(next, defaults[String(next.Código)] ?? { Planta: '301', Proceso: 'Formado', Máquina: 'YODER 1' });
  }
  if (masterKey === 'montages' && !next.Proceso) next.Proceso = 'Formado';
  if (masterKey === 'montages' && !next['Tipo de laminado']) next['Tipo de laminado'] = next['Familia de laminado'] || next.Familia || '';
  if (masterKey === 'machines' || masterKey === 'montages') {
    if (next.Código) next.Código = String(next.Código).toUpperCase();
    if (next.Máquina) next.Máquina = String(next.Máquina).toUpperCase();
  }
  if (masterKey === 'montages') {
    if (next.Montaje) next.Montaje = String(next.Montaje).toUpperCase();
    if (next['Tipo de laminado']) next['Tipo de laminado'] = String(next['Tipo de laminado']).toUpperCase();
  }
  if (masterKey === 'products' || masterKey === 'itemMappings') {
    if (next.Planta) next.Planta = String(next.Planta).split(' · ')[0].trim();
    for (const field of ['Código item', 'Referencia', 'ERP ID', 'Unidad de medida', 'Línea', 'Sublinea', 'Proceso', 'Máquina', 'Código de montaje', 'Montaje', 'Diámetro', 'Espesor', 'Origen']) {
      if (next[field] !== undefined && String(next[field]).trim()) next[field] = String(next[field]).trim().toUpperCase();
    }
    if (masterKey === 'itemMappings') {
      const mappingStatus = normalizeIdentity(next['Estado de mapeo']);
      next['Estado de mapeo'] = mappingStatus === 'VALIDADO' || mappingStatus === 'ERROR' ? mappingStatus : 'PENDIENTE';
      if (next['Estado de mapeo'] === 'PENDIENTE' && next.Máquina && next.Montaje && next['Código de montaje']) next['Estado de mapeo'] = 'VALIDADO';
    }
    next.Origen = next.Origen || 'ERP';
    next['Última actualización'] = String(next['Última actualización'] || new Date().toISOString().slice(0, 10)).slice(0, 10);
  }
  if (masterKey === 'capacities') {
    if (next.Planta) next.Planta = String(next.Planta).split(' · ')[0].trim();
    if (next['Horas efectivas'] === undefined && next['Horas netas'] !== undefined) next['Horas efectivas'] = next['Horas netas'];
    if (next['Kg producidos'] === undefined && next['Kg totales'] !== undefined) next['Kg producidos'] = next['Kg totales'];
    if (next['Kg producidos'] === undefined && next['Kg promedio/orden'] !== undefined && next.Órdenes !== undefined) {
      const averageKilograms = parseDecimalValue(next['Kg promedio/orden']);
      const orders = parseDecimalValue(next.Órdenes);
      if (Number.isFinite(averageKilograms) && Number.isFinite(orders)) next['Kg producidos'] = averageKilograms * orders;
    }
    next.Escenario = normalizeIdentity(next.Escenario) === 'REFERENCIA' ? 'REFERENCIA' : 'MONTAJE';
    if (next.Máquina) next.Máquina = String(next.Máquina).trim().toUpperCase();
    if (next.Montaje) next.Montaje = String(next.Montaje).trim().toUpperCase();
    if (next['Código de montaje']) next['Código de montaje'] = String(next['Código de montaje']).trim().toUpperCase();
    for (const field of ['Referencia / Ítem', 'Diámetro', 'Espesor']) {
      if (next[field] !== undefined && String(next[field]).trim()) next[field] = String(next[field]).trim().toUpperCase();
    }
    if (next['Fecha corte'] !== undefined) next['Fecha corte'] = normalizeCapacityDate(next['Fecha corte']);
    if (next.Origen !== undefined) next.Origen = String(next.Origen).trim().toUpperCase();
    const effectiveHours = parseDecimalValue(next['Horas efectivas']);
    const producedKilograms = parseDecimalValue(next['Kg producidos']);
    if (Number.isFinite(effectiveHours)) next['Horas efectivas'] = effectiveHours.toFixed(2);
    if (Number.isFinite(producedKilograms)) next['Kg producidos'] = producedKilograms.toFixed(2);
    next['Kg/h'] = Number.isFinite(effectiveHours) && effectiveHours > 0 && Number.isFinite(producedKilograms) ? (producedKilograms / effectiveHours).toFixed(2) : '';
    next.Origen = next.Origen || 'PLANTILLA APS';
    delete next['Kg promedio/orden'];
    delete next.Órdenes;
    delete next['Kg totales'];
    delete next['Horas netas'];
    delete next['Kg/h real'];
    delete next['Unidades/h'];
    delete next.Eficiencia;
    delete next['Eficiencia (%)'];
  }
  if (masterKey === 'montages' && next.Espesor !== undefined) {
    const raw = String(next.Espesor ?? '').trim().replace(',', '.');
    const numeric = Number(raw.replace(/[^0-9.-]/g, ''));
    if (Number.isFinite(numeric) && numeric > 0) {
      const inches = numeric > 1 ? numeric / 1000 : numeric;
      next.Espesor = inches.toFixed(3);
      next['Espesor (mm)'] = (inches * 25.4).toFixed(2);
    }
  }
  if (masterKey === 'thicknesses' && next['Espesor (mil)'] !== undefined) {
    const mil = parseThicknessMil(next['Espesor (mil)']);
    if (Number.isFinite(mil)) {
      next['Espesor (mil)'] = String(Number.isInteger(mil) ? mil : mil.toFixed(3));
      next['Espesor (in)'] = (mil / 1000).toFixed(3);
      next['Espesor (mm)'] = (mil * 0.0254).toFixed(2);
    }
  }
  if (masterKey === 'thicknesses' && next['Espesor (in)'] !== undefined) {
    const inches = Number(String(next['Espesor (in)']).trim().replace(',', '.').replace(/[^0-9.-]/g, ''));
    if (Number.isFinite(inches)) {
      next['Espesor (in)'] = inches.toFixed(3);
      next['Espesor (mm)'] = (inches * 25.4).toFixed(2);
      next.Código = thicknessCode(next['Espesor (in)']);
    }
  }
  if (masterKey === 'thicknesses') delete next['Espesor (mil)'];
  if (masterKey === 'laminateFamilies') {
    if (next.Código) next.Código = String(next.Código).toUpperCase();
    if (next['Familia de laminado']) next['Familia de laminado'] = String(next['Familia de laminado']).toUpperCase();
    delete next.Norma;
  }
  if ((masterKey === 'capacities' || masterKey === 'standardTimes') && !next.Proceso && next.Operación) next.Proceso = next.Operación;
  return next;
}
function isRemovedMachine(value: unknown) {
  return normalizeIdentity(value) === 'YODER 2';
}
function isRemovedMontage(value: unknown) {
  return normalizeIdentity(value).replace(/[″”]/g, '"') === 'MONTAJE 4" N';
}
function sanitizeRemovedReferences(source: Record<string, RecordItem[]>) {
  const sanitized = Object.fromEntries(Object.entries(source).map(([key, list]) => [
    key,
    (list ?? []).filter((record) => {
      const machine = record.Máquina ?? record.Maquina ?? record.machine;
      const montage = record.Montaje ?? record.montage;
      const incompleteCapacity = key === 'capacities' && (!String(record.Escenario ?? '').trim() || !String(record.Máquina ?? '').trim() || !String(record.Montaje ?? '').trim() || !String(record['Código de montaje'] ?? '').trim() || !String(record['Fecha corte'] ?? '').trim() || !String(record['Horas efectivas'] ?? '').trim() || !String(record['Kg producidos'] ?? '').trim() || (String(record.Escenario ?? '').toUpperCase() === 'REFERENCIA' && !String(record['Referencia / Ítem'] ?? '').trim()));
      return !isRemovedMachine(machine) &&
        !incompleteCapacity &&
        normalizeIdentity(record.Código) !== 'M-4N' &&
        !isRemovedMontage(montage) &&
        normalizeIdentity(record.Desde) !== 'M-4N' &&
        normalizeIdentity(record.Hacia) !== 'M-4N';
    }),
  ]));
  return sanitized as Record<string, RecordItem[]>;
}
type MasterTab = 'estructura' | 'procesos' | 'producto' | 'demanda';
type CapacityView = 'montage' | 'reference';
const masterTabs: { key: MasterTab; label: string; description: string }[] = [
  { key: 'estructura', label: 'Estructura productiva', description: 'Plantas, máquinas y calendarios' },
  { key: 'procesos', label: 'Procesos y capacidad', description: 'Procesos, rutas, tiempos y setups' },
  { key: 'producto', label: 'Producto y materiales', description: 'Referencias, montajes e inventario' },
  { key: 'demanda', label: 'Demanda', description: 'Pedidos y órdenes de producción' },
];
const masterTabKeys: Record<MasterTab, MasterDefinition['key'][]> = {
  estructura: ['plants', 'machines', 'calendars'],
  procesos: ['processTypes', 'operations', 'routes', 'capacities', 'standardTimes', 'setups'],
  producto: ['products', 'itemMappings', 'montages', 'materials'],
  demanda: ['orders'],
};
const visibleMasterDefinitions = masterDefinitions.filter((item) => item.key !== 'operations').sort((left, right) => Number(left.number) - Number(right.number));

export function MastersView({ requestedMasterKey }: { requestedMasterKey?: MasterKey }) {
  const [selectedKey, setSelectedKey] = useState<MasterDefinition['key'] | null>(requestedMasterKey ?? 'plants');
  const [records, setRecords] = useState<Record<string, RecordItem[]>>(() => {
    const defaults = Object.fromEntries(masterDefinitions.map((item) => [item.key, item.records.map((record) => normalizeRecord(record, item.key))]));
    try {
      const stored = window.localStorage.getItem(mastersStorageKey);
      if (!stored) return defaults;
      const saved = JSON.parse(stored) as Record<string, RecordItem[]>;
      return sanitizeRemovedReferences(Object.fromEntries(masterDefinitions.map((item) => [item.key, (saved[item.key] ?? defaults[item.key]).map((record) => normalizeRecord(record, item.key))])));
    } catch {
      return defaults;
    }
  });
  const [form, setForm] = useState<RecordItem>({});
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [deleteRequest, setDeleteRequest] = useState<DeleteRequest | null>(null);
  const [erpUrl, setErpUrl] = useState('');
  const [erpStatus, setErpStatus] = useState('Sin configurar');
  const [integrationSource, setIntegrationSource] = useState<'API MES' | 'API ERP'>('API MES');
  const [capacitySyncStatus, setCapacitySyncStatus] = useState('Sin sincronización');
  const [plantFilter, setPlantFilter] = useState('Todas');
  const [processFilter, setProcessFilter] = useState('Todas');
  const [machineFilter, setMachineFilter] = useState('Todas');
  const [montageFilter, setMontageFilter] = useState('Todas');
  const [capacityView, setCapacityView] = useState<CapacityView>('montage');
  const [remoteReady, setRemoteReady] = useState(!supabaseConfigured);
  const [saveStatus, setSaveStatus] = useState(supabaseConfigured ? 'Esperando sincronización' : 'Modo demo');
  const montageImportRef = useRef<HTMLInputElement>(null);
  const selected = visibleMasterDefinitions.find((item) => item.key === selectedKey) ?? null;
  const selectedRecords = selected ? ((selected.key === 'thicknesses' ? Array.from(new Map((records[selected.key] ?? []).filter((record) => String(record['Espesor (in)'] ?? '').trim()).map((record) => [normalizeIdentity(record['Espesor (in)']), record])).values()) : (records[selected.key] ?? [])).map((record) => record).sort((left, right) => {
    if (selected.key === 'thicknesses') return thicknessNumber(left, selected.key) - thicknessNumber(right, selected.key);
    if (selected.key === 'montages') return montageNumber(left) - montageNumber(right) || thicknessNumber(left, selected.key) - thicknessNumber(right, selected.key);
    if (selected.key === 'capacities') return String(left.Máquina ?? '').localeCompare(String(right.Máquina ?? '')) || montageNumber(left) - montageNumber(right) || String(left.Montaje ?? '').localeCompare(String(right.Montaje ?? '')) || String(left['Referencia / Ítem'] ?? '').localeCompare(String(right['Referencia / Ítem'] ?? '')) || String(right['Fecha corte'] ?? '').localeCompare(String(left['Fecha corte'] ?? ''));
    return 0;
  })) : [];
  const selectedPlantCode = plantFilter.split(' · ')[0];
  const filteredRecords = selectedRecords.filter((record) =>
    (plantFilter === 'Todas' || !record.Planta || record.Planta === plantFilter || record.Planta === selectedPlantCode) &&
    (selectedKey !== 'capacities' || String(record.Escenario ?? 'MONTAJE').toUpperCase() === (capacityView === 'reference' ? 'REFERENCIA' : 'MONTAJE')) &&
    ((selectedKey !== 'montages' && selectedKey !== 'itemMappings') || (montageFilter === 'Todas' || record.Montaje === montageFilter) && (processFilter === 'Todas' || record.Proceso === processFilter) && (machineFilter === 'Todas' || record.Máquina === machineFilter))
  );
  const processOptions = (records.processTypes ?? []).filter((record) => !record.__blocked && record.Estado !== 'Inactivo').map((record) => String(record.Proceso)).filter(Boolean);
  const montageProcessOptions = Array.from(new Set((records.machines ?? []).filter((record) => plantFilter === 'Todas' || record.Planta === selectedPlantCode).filter((record) => !record.__blocked && record.Estado !== 'Inactivo').map((record) => String(record.Proceso)).filter(Boolean)));
  const machineOptions = Array.from(new Set((records.machines ?? []).filter((record) => plantFilter === 'Todas' || record.Planta === selectedPlantCode).filter((record) => processFilter === 'Todas' || record.Proceso === processFilter).filter((record) => !record.__blocked && record.Estado !== 'Inactivo').map((record) => String(record.Máquina).toUpperCase()).filter(Boolean)));
  const capacityMachineOptions = Array.from(new Set((records.machines ?? []).filter((record) => plantFilter === 'Todas' || record.Planta === selectedPlantCode).filter((record) => !record.__blocked && record.Estado !== 'Inactivo').map((record) => String(record.Máquina ?? '').trim().toUpperCase()).filter(Boolean))).sort((left, right) => left.localeCompare(right));
  const familyOptions = (records.laminateFamilies ?? []).filter((record) => !record.__blocked && record.Estado !== 'Inactivo').map((record) => String(record['Familia de laminado'])).filter(Boolean);
  const montageOptions = Array.from(new Set((records.montages ?? []).filter((record) => !record.__blocked && record.Estado !== 'Inactivo').map((record) => String(record.Montaje ?? '')).filter(Boolean)));
  const capacityMontageRecords = (records.montages ?? []).filter((record) => !record.__blocked && record.Estado !== 'Inactivo').filter((record) => plantFilter === 'Todas' || !record.Planta || record.Planta === plantFilter || record.Planta === selectedPlantCode).filter((record) => !form.Máquina || String(record.Máquina ?? '').trim().toUpperCase() === String(form.Máquina).trim().toUpperCase());
  const capacityMontageOptions = Array.from(new Set(capacityMontageRecords.map((record) => String(record.Montaje ?? '').trim().toUpperCase()).filter(Boolean))).sort((left, right) => montageNumber({ Montaje: left }) - montageNumber({ Montaje: right }) || left.localeCompare(right));
  const selectedCapacityMontage = capacityMontageRecords.find((record) => normalizeIdentity(record.Montaje) === normalizeIdentity(form.Montaje));
  const capacityMontageCode = String(form['Código de montaje'] || selectedCapacityMontage?.Código || '').trim().toUpperCase();
  const referenceOptions = Array.from(new Set((records.products ?? []).filter((record) => !record.__blocked && record.Estado !== 'Inactivo').map((record) => String(record.Referencia ?? '').trim().toUpperCase()).filter(Boolean))).sort();
  const productCodeOptions = Array.from(new Set((records.products ?? []).filter((record) => !record.__blocked && record.Estado !== 'Inactivo').map((record) => String(record['Código item'] ?? '').trim().toUpperCase()).filter(Boolean))).sort();
  const mappingMachineOptions = Array.from(new Set((records.machines ?? []).filter((record) => !record.__blocked && record.Estado !== 'Inactivo').filter((record) => plantFilter === 'Todas' || record.Planta === selectedPlantCode).map((record) => String(record.Máquina ?? '').trim().toUpperCase()).filter(Boolean))).sort();
  const mappingMontageRecords = (records.montages ?? []).filter((record) => !record.__blocked && record.Estado !== 'Inactivo').filter((record) => plantFilter === 'Todas' || !record.Planta || record.Planta === plantFilter || record.Planta === selectedPlantCode).filter((record) => !form.Máquina || normalizeIdentity(record.Máquina) === normalizeIdentity(form.Máquina));
  const mappingMontageOptions = Array.from(new Set(mappingMontageRecords.map((record) => String(record.Montaje ?? '').trim().toUpperCase()).filter(Boolean))).sort((left, right) => montageNumber({ Montaje: left }) - montageNumber({ Montaje: right }) || left.localeCompare(right));
  const selectedMappingMontage = mappingMontageRecords.find((record) => normalizeIdentity(record.Montaje) === normalizeIdentity(form.Montaje));
  const mappingMontageCode = String(form['Código de montaje'] || selectedMappingMontage?.Código || '').trim().toUpperCase();
  const formEffectiveHours = parseDecimalValue(form['Horas efectivas']);
  const formProducedKilograms = parseDecimalValue(form['Kg producidos']);
  const formKilogramsPerHour = Number.isFinite(formEffectiveHours) && formEffectiveHours > 0 && Number.isFinite(formProducedKilograms) ? (formProducedKilograms / formEffectiveHours).toFixed(2) : '';
  const montageCodeOptions = Array.from(new Set((records.montages ?? []).filter((record) => !record.__blocked && record.Estado !== 'Inactivo').map((record) => String(record.Código ?? '').trim().toUpperCase()).filter(Boolean))).sort();
  const montageFilterOptions = Array.from(new Set(
    selectedRecords
      .filter((record) => !record.__blocked && record.Estado !== 'Inactivo')
      .filter((record) => plantFilter === 'Todas' || !record.Planta || record.Planta === plantFilter || record.Planta === selectedPlantCode)
      .filter((record) => processFilter === 'Todas' || record.Proceso === processFilter)
      .filter((record) => machineFilter === 'Todas' || String(record.Máquina ?? '').toUpperCase() === machineFilter)
      .map((record) => String(record.Montaje ?? ''))
      .filter(Boolean)
  )).sort((left, right) => montageNumber({ Montaje: left }) - montageNumber({ Montaje: right }) || left.localeCompare(right));
  const montageFilterOptionsKey = montageFilterOptions.join('\u0000');
  const montageContextRecords = selectedKey === 'montages'
    ? selectedRecords
      .filter((record) => !record.__blocked && record.Estado !== 'Inactivo')
      .filter((record) => plantFilter === 'Todas' || !record.Planta || record.Planta === plantFilter || record.Planta === selectedPlantCode)
      .filter((record) => processFilter === 'Todas' || record.Proceso === processFilter)
    : [];
  const summaryMachineNames = Array.from(new Set(montageContextRecords.map((record) => String(record.Máquina ?? '').trim().toUpperCase()).filter(Boolean)))
    .filter((machine) => machineFilter === 'Todas' || machine === machineFilter)
    .sort((left, right) => left.localeCompare(right));
  const machineMontageSummary = summaryMachineNames.map((machine) => {
    const machineRecords = montageContextRecords.filter((record) => String(record.Máquina ?? '').trim().toUpperCase() === machine);
    return {
      machine,
      montageCount: new Set(machineRecords.map((record) => String(record.Montaje ?? '').trim()).filter(Boolean)).size,
      thicknessCount: new Set(machineRecords.map((record) => String(record.Espesor ?? '').trim()).filter(Boolean)).size,
      recordCount: machineRecords.length,
    };
  });
  const capacitySummaryRecords = selectedKey === 'capacities' ? filteredRecords.filter((record) => !record.__blocked && record.Estado !== 'Inactivo') : [];
  const capacitySummaryHours = capacitySummaryRecords.reduce((total, record) => total + (Number.isFinite(parseDecimalValue(record['Horas efectivas'])) ? parseDecimalValue(record['Horas efectivas']) : 0), 0);
  const capacitySummaryKilograms = capacitySummaryRecords.reduce((total, record) => total + (Number.isFinite(parseDecimalValue(record['Kg producidos'])) ? parseDecimalValue(record['Kg producidos']) : 0), 0);
  const capacitySummaryMachines = new Set(capacitySummaryRecords.map((record) => normalizeIdentity(record.Máquina)).filter(Boolean)).size;
  const thicknessOptions = Array.from(new Set(
    (records.thicknesses ?? [])
      .filter((record) =>
        !record.__blocked &&
        record.Estado !== 'Inactivo' &&
        (selectedKey !== 'montages' || !form['Familia de laminado'] || String(record['Familia de laminado']) === String(form['Familia de laminado']))
      )
      .map((record) => String(record['Espesor (in)'] ?? ''))
      .filter(Boolean)
  )).sort((left, right) => Number(left) - Number(right));
  const selectedFields = selected ? selected.fields.filter((field) => selected.key === 'thicknesses' ? !['Espesor (mil)', 'Familia de laminado', 'Norma'].includes(field) : selected.key === 'laminateFamilies' ? !['Norma', 'Espesor mínimo (in)', 'Espesor mínimo (mil)', 'Espesor mínimo (mm)', 'Espesor máximo (in)', 'Espesor máximo (mil)', 'Espesor máximo (mm)'].includes(field) : true) : [];
  const visibleFields = selectedFields.filter((field) => {
    if (selectedKey === 'machines') return field !== 'Planta';
    if (selectedKey === 'montages') return !['Planta', 'Proceso'].includes(field);
    if (selectedKey === 'capacities') {
      if (['Planta', 'Escenario'].includes(field)) return false;
      if (capacityView === 'montage' && ['Referencia / Ítem', 'Diámetro', 'Espesor'].includes(field)) return false;
      return true;
    }
    return true;
  });
  const capacityTemplateFields = capacityView === 'montage'
    ? ['Planta', 'Escenario', 'Máquina', 'Montaje', 'Código de montaje', 'Fecha corte', 'Horas efectivas', 'Kg producidos', 'Kg/h', 'Origen']
    : ['Planta', 'Escenario', 'Máquina', 'Montaje', 'Código de montaje', 'Referencia / Ítem', 'Diámetro', 'Espesor', 'Fecha corte', 'Horas efectivas', 'Kg producidos', 'Kg/h', 'Origen'];
  const visibleMasters: MasterDefinition[] = [];

  useEffect(() => {
    window.localStorage.setItem(mastersStorageKey, JSON.stringify(records));
    if (!remoteReady || !supabaseConfigured) {
      if (!supabaseConfigured) setSaveStatus('Modo demo');
      return;
    }
    let active = true;
    setSaveStatus('Guardando en Supabase…');
    void saveMasterState(records)
      .then(() => {
        if (active) setSaveStatus(`Guardado en Supabase · ${new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' })}`);
      })
      .catch(() => {
        if (active) setSaveStatus('Error al guardar en Supabase');
      });
    return () => { active = false; };
  }, [records, remoteReady]);
  useEffect(() => {
    if (requestedMasterKey && requestedMasterKey !== selectedKey) {
      setSelectedKey(requestedMasterKey);
      setForm({});
      setEditingIndex(null);
    }
  }, [requestedMasterKey, selectedKey]);
  useEffect(() => {
    if ((selectedKey === 'montages' || selectedKey === 'itemMappings') && montageFilter !== 'Todas' && !montageFilterOptions.includes(montageFilter)) {
      setMontageFilter('Todas');
    }
  }, [selectedKey, montageFilter, montageFilterOptionsKey]);
  const editFormRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (editingIndex !== null) requestAnimationFrame(() => editFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  }, [editingIndex]);
  useEffect(() => {
    if (!supabaseConfigured) return;
    let cancelled = false;
    void loadMasterState()
      .then((remoteRecords) => {
        if (cancelled) return;
        if (remoteRecords) {
          const normalizedRemote = Object.fromEntries(Object.entries(remoteRecords as Record<string, RecordItem[]>).map(([key, list]) => [key, (list ?? []).map((record) => normalizeRecord(record, key as MasterKey))]));
          setRecords(sanitizeRemovedReferences(normalizedRemote));
        }
        setRemoteReady(true);
      })
      .catch(() => {
        if (!cancelled) setRemoteReady(true);
      });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    setRecords((current) => {
      const currentThicknesses = current.thicknesses ?? [];
      const migratedThicknesses = currentThicknesses.map((record) => normalizeRecord(record, 'thicknesses'));
      const currentMontages = current.montages ?? [];
      const migratedMontages = currentMontages.map((record) => normalizeRecord(record, 'montages'));
      const currentCapacities = current.capacities ?? [];
      const migratedCapacities = currentCapacities.map((record) => {
        const matchingMontage = migratedMontages.find((montage) => normalizeIdentity(montage.Montaje) === normalizeIdentity(record.Montaje) && (!record.Máquina || normalizeIdentity(montage.Máquina) === normalizeIdentity(record.Máquina)) && (!record.Planta || normalizeIdentity(montage.Planta) === normalizeIdentity(record.Planta)));
        return normalizeRecord({ ...record, 'Código de montaje': record['Código de montaje'] || matchingMontage?.Código || '' }, 'capacities');
      });
      const familyDefinition = masterDefinitions.find((item) => item.key === 'laminateFamilies');
      const currentFamilies = current.laminateFamilies ?? [];
      const configuredFamilies = (familyDefinition?.records ?? []).filter((record) => ['Laminado caliente', 'Laminado caliente estructural', 'Laminado frío', 'Laminado galvanizado', 'Prepintado'].includes(String(record['Familia de laminado'])));
      const familyAliases: Record<string, string> = { 'LAM-CA': 'Laminado caliente', 'LAM-CAE': 'Laminado caliente estructural', 'LAM-FRI': 'Laminado frío', 'LAM-GAL': 'Laminado galvanizado', 'LAM-PRE': 'Prepintado' };
      const normalizedFamilies = currentFamilies.map((record) => {
        const code = String(record.Código ?? '').trim().toUpperCase();
        const currentName = String(record['Familia de laminado'] ?? '').trim().toLowerCase();
        const targetName = familyAliases[code] ?? (currentName.includes('caliente') && currentName.includes('estruct') ? 'Laminado caliente estructural' : currentName.includes('caliente') ? 'Laminado caliente' : currentName.includes('frio') || currentName.includes('frío') ? 'Laminado frío' : currentName.includes('galvan') ? 'Laminado galvanizado' : currentName.includes('prepint') ? 'Prepintado' : '');
        const seed = configuredFamilies.find((item) => item['Familia de laminado'] === targetName);
        return seed ? normalizeRecord({ ...seed, ...record, 'Familia de laminado': targetName, Norma: record.Norma || seed.Norma, 'Espesor mínimo (in)': record['Espesor mínimo (in)'] || seed['Espesor mínimo (in)'], 'Espesor mínimo (mil)': record['Espesor mínimo (mil)'] || seed['Espesor mínimo (mil)'], 'Espesor mínimo (mm)': record['Espesor mínimo (mm)'] || seed['Espesor mínimo (mm)'], 'Espesor máximo (in)': record['Espesor máximo (in)'] || seed['Espesor máximo (in)'], 'Espesor máximo (mil)': record['Espesor máximo (mil)'] || seed['Espesor máximo (mil)'], 'Espesor máximo (mm)': record['Espesor máximo (mm)'] || seed['Espesor máximo (mm)'] }, 'laminateFamilies') : record;
      });
      const existingFamilyNames = new Set(normalizedFamilies.map((record) => String(record['Familia de laminado'] ?? '').trim().toLowerCase()));
      const missingFamilies = configuredFamilies.filter((record) => !existingFamilyNames.has(String(record['Familia de laminado']).trim().toLowerCase())).map((record) => normalizeRecord(record, 'laminateFamilies'));
      const migratedFamilies = [...normalizedFamilies.filter((record) => configuredFamilies.some((item) => String(item['Familia de laminado']).trim().toLowerCase() === String(record['Familia de laminado'] ?? '').trim().toLowerCase())), ...missingFamilies];
      const thicknessDefinition = masterDefinitions.find((item) => item.key === 'thicknesses');
      const existingThicknessCodes = new Set(migratedThicknesses.map((record) => String(record.Código ?? '').trim().toUpperCase()));
      const missingThicknesses = (thicknessDefinition?.records ?? [])
        .filter((record) => !existingThicknessCodes.has(String(record.Código ?? '').trim().toUpperCase()))
        .map((record) => normalizeRecord(record, 'thicknesses'));
      const completeThicknesses = [...migratedThicknesses, ...missingThicknesses];
      const uniqueThicknesses = Array.from(new Map(
        completeThicknesses
          .filter((record) => String(record['Espesor (in)'] ?? '').trim())
          .map((record) => [normalizeIdentity(record['Espesor (in)']), record])
      ).values());
      if (JSON.stringify(currentThicknesses) === JSON.stringify(uniqueThicknesses) && JSON.stringify(currentFamilies) === JSON.stringify(migratedFamilies) && JSON.stringify(currentMontages) === JSON.stringify(migratedMontages) && JSON.stringify(currentCapacities) === JSON.stringify(migratedCapacities)) return current;
      return { ...current, thicknesses: uniqueThicknesses, laminateFamilies: migratedFamilies, montages: migratedMontages, capacities: migratedCapacities };
    });
  }, []);

  function openMaster(master: MasterDefinition) { setSelectedKey(master.key); setForm({}); setEditingIndex(null); setPlantFilter('Todas'); setProcessFilter('Todas'); setMachineFilter('Todas'); setMontageFilter('Todas'); if (master.key === 'capacities') setCapacityView('montage'); }
  async function syncCapacitiesFromIntegration() {
    const endpoint = erpUrl.trim();
    if (!endpoint) { setErpStatus('Ingresa un endpoint antes de sincronizar'); setCapacitySyncStatus('Falta endpoint'); return; }
    setCapacitySyncStatus('Consultando fuente…');
    try {
      const response = await fetch(endpoint, { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json() as unknown;
      const rows = parseCapacityIntegrationPayload(payload);
      let created = 0;
      let updated = 0;
      const incoming = rows.map((row) => {
        const plant = String(row.Planta ?? (plantFilter !== 'Todas' ? selectedPlantCode : '')).trim();
        const montage = String(row.Montaje ?? '').trim().toUpperCase();
        const machine = String(row.Máquina ?? '').trim().toUpperCase();
        const matchingMontage = (records.montages ?? []).find((record) => normalizeIdentity(record.Planta) === normalizeIdentity(plant) && normalizeIdentity(record.Máquina) === normalizeIdentity(machine) && normalizeIdentity(record.Montaje) === normalizeIdentity(montage));
        return normalizeRecord({ ...row, Planta: plant, Máquina: machine, Montaje: montage, 'Código de montaje': row['Código de montaje'] || matchingMontage?.Código || '', Origen: integrationSource }, 'capacities');
      }).filter((record) => String(record.Planta ?? '').trim() && String(record.Máquina ?? '').trim() && String(record.Montaje ?? '').trim() && String(record['Código de montaje'] ?? '').trim() && String(record['Fecha corte'] ?? '').trim() && Number(parseDecimalValue(record['Horas efectivas'])) > 0 && Number(parseDecimalValue(record['Kg producidos'])) >= 0 && (String(record.Escenario).toUpperCase() !== 'REFERENCIA' || String(record['Referencia / Ítem'] ?? '').trim()));
      if (!incoming.length) throw new Error('La fuente no devolvió filas válidas para Capacidades.');
      setRecords((current) => {
        const next = [...(current.capacities ?? [])];
        const positions = new Map(next.map((record, index) => [getRecordIdentity('capacities', 'Máquina', record), index]));
        incoming.forEach((record) => {
          const identity = getRecordIdentity('capacities', 'Máquina', record);
          const position = positions.get(identity);
          if (position === undefined) { positions.set(identity, next.length); next.push(record); created += 1; }
          else { next[position] = { ...next[position], ...record }; updated += 1; }
        });
        return { ...current, capacities: next };
      });
      setErpStatus(`${integrationSource} consultada`);
      setCapacitySyncStatus(`${created} nuevos · ${updated} actualizados · guardando en Supabase`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'No fue posible consultar la fuente.';
      setErpStatus('Error de integración');
      setCapacitySyncStatus(message);
    }
  }
  async function syncReferencesFromIntegration() {
    const endpoint = erpUrl.trim();
    if (!endpoint) { setErpStatus('Ingresa un endpoint antes de sincronizar'); setCapacitySyncStatus('Falta endpoint'); return; }
    setCapacitySyncStatus('Consultando referencias ERP…');
    try {
      const response = await fetch(endpoint, { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json() as unknown;
      const rows = parseReferenceIntegrationPayload(payload);
      if (!rows.length) throw new Error('La fuente no devolvió ítems ERP.');
      const today = new Date().toISOString().slice(0, 10);
      const incomingProducts = rows.map((row) => normalizeRecord({ ...row, Origen: integrationSource, 'Última actualización': row['Última actualización'] || today }, 'products')).filter((record) => String(record['Código item'] || record.Referencia || '').trim());
      const incomingMappings = rows
        .filter((row) => String(row.Proceso ?? '').trim() || String(row.Máquina ?? '').trim() || String(row.Montaje ?? '').trim())
        .map((row) => normalizeRecord({ ...row, Planta: row.Planta || (plantFilter !== 'Todas' ? selectedPlantCode : '301'), Origen: integrationSource, 'Última actualización': row['Última actualización'] || today }, 'itemMappings'))
        .filter((record) => String(record['Código item'] || record.Referencia || '').trim() && String(record.Proceso || '').trim());
      let created = 0;
      let updated = 0;
      setRecords((current) => {
        const nextProducts = [...(current.products ?? [])];
        const productPositions = new Map(nextProducts.map((record, index) => [getRecordIdentity('products', 'Código item', record), index]));
        incomingProducts.forEach((record) => {
          const identity = getRecordIdentity('products', 'Código item', record);
          const position = productPositions.get(identity);
          if (position === undefined) { productPositions.set(identity, nextProducts.length); nextProducts.push(record); created += 1; }
          else { nextProducts[position] = { ...nextProducts[position], ...record }; updated += 1; }
        });
        const nextMappings = [...(current.itemMappings ?? [])];
        const mappingPositions = new Map(nextMappings.map((record, index) => [getRecordIdentity('itemMappings', 'Máquina', record), index]));
        incomingMappings.forEach((record) => {
          const identity = getRecordIdentity('itemMappings', 'Máquina', record);
          const position = mappingPositions.get(identity);
          if (position === undefined) { mappingPositions.set(identity, nextMappings.length); nextMappings.push(record); created += 1; }
          else { nextMappings[position] = { ...nextMappings[position], ...record }; updated += 1; }
        });
        return { ...current, products: nextProducts, itemMappings: nextMappings };
      });
      setErpStatus(`${integrationSource} consultada`);
      setCapacitySyncStatus(`${created} nuevos · ${updated} actualizados · guardando en Supabase`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'No fue posible consultar la fuente.';
      setErpStatus('Error de integración');
      setCapacitySyncStatus(message);
    }
  }
  function saveRecord(event: FormEvent) {
    event.preventDefault();
    if (!selected || !selected.fields.some((field) => form[field]?.trim())) return;
    if ((selected.key === 'machines' || selected.key === 'montages') && editingIndex === null && plantFilter === 'Todas') { window.alert('Seleccione una planta en el filtro antes de crear un registro.'); return; }
    if (selected.key === 'montages' && editingIndex === null && processFilter === 'Todas') { window.alert('Seleccione un proceso en el filtro antes de crear un montaje.'); return; }
    if (selected.key === 'montages' && editingIndex === null && machineFilter === 'Todas' && !form.Máquina) { window.alert('Seleccione una máquina en el filtro o en el formulario antes de crear un montaje.'); return; }
    if (selected.key === 'montages') {
      const machine = String(form.Máquina || (machineFilter !== 'Todas' ? machineFilter : '')).trim();
      const missing = [
        ['Código', form.Código],
        ['Montaje', form.Montaje],
        ['Tipo de laminado', form['Tipo de laminado']],
        ['Espesor', form.Espesor],
        ['Máquina', machine],
      ].filter(([, value]) => !String(value ?? '').trim()).map(([field]) => field);
      if (missing.length) { window.alert(`Complete los siguientes campos del montaje: ${missing.join(', ')}.`); return; }
    }
    if (selected.key === 'capacities' && editingIndex === null && plantFilter === 'Todas') { window.alert('Seleccione una planta en el filtro antes de crear una capacidad.'); return; }
    if (selected.key === 'capacities') {
      const missing = [
        ['Escenario', capacityView === 'reference' ? 'REFERENCIA' : 'MONTAJE'],
        ['Máquina', form.Máquina],
        ['Montaje', form.Montaje],
        ['Código de montaje', capacityMontageCode],
        ...(capacityView === 'reference' ? [['Referencia / Ítem', form['Referencia / Ítem']] as [string, any]] : []),
        ['Fecha corte', form['Fecha corte']],
        ['Horas efectivas', form['Horas efectivas']],
        ['Kg producidos', form['Kg producidos']],
      ].filter(([, value]) => !String(value ?? '').trim()).map(([field]) => field);
      if (missing.length) { window.alert(`Complete los siguientes campos de la capacidad: ${missing.join(', ')}.`); return; }
      const effectiveHours = parseDecimalValue(form['Horas efectivas']);
      const producedKilograms = parseDecimalValue(form['Kg producidos']);
      if (!Number.isFinite(effectiveHours) || effectiveHours <= 0) { window.alert('Las horas efectivas deben ser mayores que cero.'); return; }
      if (!Number.isFinite(producedKilograms) || producedKilograms < 0) { window.alert('Los kg producidos deben ser un número igual o mayor que cero.'); return; }
    }
    if (selected.key === 'itemMappings' && editingIndex === null && plantFilter === 'Todas') { window.alert('Seleccione una planta en el filtro antes de crear un mapeo.'); return; }
    if (selected.key === 'itemMappings') {
      const mappingStatus = normalizeIdentity(form['Estado de mapeo'] || 'PENDIENTE');
      const missing = [
        ['Código item', form['Código item']],
        ['Referencia', form.Referencia],
        ['Proceso', form.Proceso],
        ...(mappingStatus === 'VALIDADO' ? [['Máquina', form.Máquina], ['Montaje', form.Montaje], ['Código de montaje', mappingMontageCode]] as [string, any][] : []),
      ].filter(([, value]) => !String(value ?? '').trim()).map(([field]) => field);
      if (missing.length) { window.alert(`Complete los siguientes campos del mapeo: ${missing.join(', ')}.`); return; }
    }
    const baseEffectiveForm = selected.key === 'machines' && !form.Planta
      ? { ...form, Planta: plantFilter.split(' · ')[0] }
      : selected.key === 'montages'
        ? { ...form, Planta: form.Planta || plantFilter.split(' · ')[0], Proceso: form.Proceso || (processFilter !== 'Todas' ? processFilter : ''), Máquina: form.Máquina || (machineFilter !== 'Todas' ? machineFilter : '') }
        : selected.key === 'capacities'
          ? { ...form, Planta: form.Planta || plantFilter.split(' · ')[0], Escenario: capacityView === 'reference' ? 'REFERENCIA' : 'MONTAJE', 'Código de montaje': form['Código de montaje'] || capacityMontageCode, Origen: form.Origen || 'PLANTILLA APS' }
          : selected.key === 'itemMappings'
            ? { ...form, Planta: form.Planta || plantFilter.split(' · ')[0], 'Código de montaje': form['Código de montaje'] || mappingMontageCode, 'Estado de mapeo': form['Estado de mapeo'] || 'PENDIENTE', Origen: form.Origen || 'APS' }
        : form;
    const effectiveForm = selected.key === 'thicknesses'
      ? { ...baseEffectiveForm, Código: thicknessCode(baseEffectiveForm['Espesor (in)']) }
      : baseEffectiveForm;
    const identityField = selected.key === 'processTypes' ? 'Proceso' : selected.key === 'capacities' || selected.key === 'itemMappings' ? 'Máquina' : selected.key === 'products' ? 'Código item' : selected.fields.includes('Código') ? 'Código' : selected.fields.includes('Referencia') ? 'Referencia' : selected.fields[0];
    const identityValue = normalizeIdentity(effectiveForm[identityField]);
    if (selected.fields.includes('Código') && !identityValue) { window.alert('Ingrese un código antes de guardar el registro.'); return; }
    const recordIdentity = getRecordIdentity(selected.key, identityField, effectiveForm);
    const duplicate = (records[selected.key] ?? []).some((record, index) => {
      if (index === editingIndex || !recordIdentity || record.__blocked || record.Estado === 'Inactivo') return false;
      if (selected.key !== 'montages') return getRecordIdentity(selected.key, identityField, record) === recordIdentity;
      return getRecordIdentity(selected.key, identityField, record) === recordIdentity;
    });
    if (duplicate) { window.alert(selected.key === 'montages' ? `El montaje ${effectiveForm.Montaje} con espesor ${effectiveForm.Espesor} y laminado ${effectiveForm['Tipo de laminado']} ya existe para la máquina ${effectiveForm.Máquina}.` : selected.key === 'capacities' ? `La capacidad ${effectiveForm.Escenario === 'REFERENCIA' ? 'de la referencia' : 'del montaje'} ya existe para ${effectiveForm.Máquina} en la fecha ${effectiveForm['Fecha corte']}.` : selected.key === 'products' ? `El código item ${effectiveForm['Código item']} ya existe en el catálogo ERP.` : selected.key === 'itemMappings' ? `El ítem ${effectiveForm['Código item']} ya tiene este mapeo para la máquina, montaje y espesor indicados.` : `El valor ${effectiveForm[identityField]} ya existe en este maestro.`); return; }
    setRecords((current) => { const next = [...(current[selected.key] ?? [])]; if (editingIndex === null) next.push(normalizeRecord({ ...effectiveForm }, selected.key)); else next[editingIndex] = normalizeRecord({ ...next[editingIndex], ...effectiveForm }, selected.key); return { ...current, [selected.key]: next }; });
    setForm({}); setEditingIndex(null);
  }
  function editRecord(index: number) { const originalIndex = selectedRecords.indexOf(filteredRecords[index]); setEditingIndex(originalIndex); setForm({ ...selectedRecords[originalIndex] }); }
  function duplicateRecord(index: number) { if (!selected) return; const originalIndex = selectedRecords.indexOf(filteredRecords[index]); const copy = { ...selectedRecords[originalIndex] }; delete copy.__blocked; const identityField = selected.key === 'processTypes' ? 'Proceso' : selected.key === 'capacities' || selected.key === 'itemMappings' ? 'Máquina' : selected.key === 'products' ? 'Código item' : selected.fields.includes('Código') ? 'Código' : selected.fields.includes('Referencia') ? 'Referencia' : selected.fields[0]; if (selected.key !== 'montages' && selected.key !== 'capacities' && selected.key !== 'itemMappings') delete copy[identityField]; setEditingIndex(null); setForm(copy); }
  function toggleBlocked(index: number) { if (!selected) return; const originalIndex = selectedRecords.indexOf(filteredRecords[index]); setRecords((current) => ({ ...current, [selected.key]: current[selected.key].map((record, row) => row === originalIndex ? { ...record, __blocked: !record.__blocked } : record) })); }
  function deleteRecord(index: number) {
    if (!selected) return;
    const record = filteredRecords[index];
    const originalIndex = selectedRecords.indexOf(record);
    if (!record || originalIndex < 0) return;
    setDeleteRequest({ masterKey: selected.key, originalIndex, record });
  }
  function confirmDelete() {
    if (!deleteRequest) return;
    const { masterKey, originalIndex, record } = deleteRequest;
    setRecords((current) => {
      const currentRecords = current[masterKey] ?? [];
      const currentIndex = currentRecords.indexOf(record);
      const removeIndex = currentIndex >= 0 ? currentIndex : originalIndex;
      return { ...current, [masterKey]: currentRecords.filter((_, row) => row !== removeIndex) };
    });
    if (selectedKey === masterKey && editingIndex === originalIndex) { setEditingIndex(null); setForm({}); }
    setDeleteRequest(null);
  }
  function exportAllMasters() {
    const workbook = XLSX.utils.book_new();
    visibleMasterDefinitions.forEach((master) => {
      const rows = (records[master.key] ?? []).map((record) => {
        const { __blocked, Operación, ...raw } = record;
        const rest = master.key === 'montages'
          ? Object.fromEntries(Object.entries(raw).filter(([field]) => field !== 'Familia'))
          : raw;
        const normalized = (master.key === 'capacities' || master.key === 'standardTimes') && !rest.Proceso && Operación
          ? { ...rest, Proceso: Operación }
          : master.key === 'montages' ? { ...rest, Espesor: rest.Espesor ?? '' } : rest;
        return __blocked ? { ...normalized, 'Bloqueado': 'Sí' } : normalized;
      });
      const sheet = XLSX.utils.json_to_sheet(rows.length ? rows : [{ Mensaje: 'Sin registros' }]);
      sheet['!cols'] = (rows.length ? Object.keys(rows[0]) : ['Mensaje']).map((field) => ({ wch: Math.min(32, Math.max(12, field.length + 3)) }));
      XLSX.utils.book_append_sheet(workbook, sheet, `${master.number} ${master.title}`.slice(0, 31));
    });
    const stamp = new Date().toISOString().slice(0, 10);
    XLSX.writeFile(workbook, `APS_Colmena_Maestros_${stamp}.xlsx`);
  }
  function exportMontages() {
    const fields = ['Código', 'Montaje', 'Familia de laminado', 'Espesor', 'Setup base', 'Planta', 'Proceso', 'Máquina'];
    const rows = (records.montages ?? []).map((record) => {
      const row = Object.fromEntries(fields.map((field) => [field, record[field] ?? ''])) as Record<string, any>;
      return record.__blocked ? { ...row, Bloqueado: 'Sí' } : row;
    });
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.json_to_sheet(rows.length ? rows : [Object.fromEntries(fields.map((field) => [field, '']))]);
    sheet['!cols'] = fields.map((field) => ({ wch: Math.min(28, Math.max(12, field.length + 3)) }));
    XLSX.utils.book_append_sheet(workbook, sheet, 'Montajes');
    XLSX.writeFile(workbook, `APS_Colmena_Montajes_${new Date().toISOString().slice(0, 10)}.xlsx`);
  }
  function downloadMontageTemplate() {
    const headers = ['Código', 'Montaje', 'Familia de laminado', 'Espesor', 'Setup base', 'Planta', 'Proceso', 'Máquina'];
    const example = ['M-EJEMPLO', 'Montaje ejemplo', 'Laminado estructural', '50', '45 min', '301', 'Formado', 'YODER 1'];
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([headers, example]);
    sheet['!cols'] = headers.map((field) => ({ wch: Math.min(28, Math.max(12, field.length + 3)) }));
    const instructions = XLSX.utils.aoa_to_sheet([
      ['Plantilla de importación · Maestro de Montajes'],
      ['Reemplace la fila de ejemplo por sus datos y conserve los encabezados.'],
      ['El Código debe ser único. Los códigos ya existentes serán omitidos durante la importación.'],
      ['Espesor debe registrarse únicamente en milésimas de pulgada, por ejemplo: 35, 50 o 125.'],
      ['Planta debe usar el código configurado: 301, 302 o 308.'],
    ]);
    instructions['!cols'] = [{ wch: 115 }];
    XLSX.utils.book_append_sheet(workbook, sheet, 'Montajes');
    XLSX.utils.book_append_sheet(workbook, instructions, 'Instrucciones');
    XLSX.writeFile(workbook, 'Plantilla_Importacion_Montajes.xlsx');
  }
  function exportCurrentMaster() {
    if (!selected) return;
    const fields = selected.key === 'capacities' ? capacityTemplateFields : selectedFields;
    const rows = (records[selected.key] ?? []).map((record) => {
      const row = Object.fromEntries(fields.map((field) => [field, record[field] ?? ''])) as Record<string, any>;
      return record.__blocked ? { ...row, Bloqueado: 'Sí' } : row;
    });
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.json_to_sheet(rows.length ? rows : [Object.fromEntries(fields.map((field) => [field, '']))]);
    sheet['!cols'] = fields.map((field) => ({ wch: Math.min(32, Math.max(12, field.length + 3)) }));
    XLSX.utils.book_append_sheet(workbook, sheet, selected.title.slice(0, 31));
    XLSX.writeFile(workbook, `APS_Colmena_${selected.title.replace(/[^a-z0-9]+/gi, '_')}_${new Date().toISOString().slice(0, 10)}.xlsx`);
  }
  function downloadCurrentTemplate() {
    if (!selected) return;
    const exampleValue = (field: string) => {
      if (field === 'Código') return `${selected.key.toUpperCase()}-EJEMPLO`;
      if (field === 'Código item') return 'ITEM-003N';
      if (field === 'Descripción') return 'TUBERÍA 3" N';
      if (field === 'Unidad de medida') return 'KG';
      if (field === 'Línea') return 'TUBERÍA';
      if (field === 'Sublinea') return 'ESTRUCTURAL';
      if (field === 'ERP ID') return 'ERP-003N';
      if (field === 'Estado') return 'Activo';
      if (field === 'Planta') return '301';
      if (field === 'Proceso') return 'Formado';
      if (field === 'Máquina') return 'YODER 1';
      if (field === 'Montaje') return 'MONTAJE 3” N';
      if (field === 'Código de montaje') return 'M-3N';
      if (field === 'Secuencia') return '20';
      if (field === 'Estado de mapeo') return 'VALIDADO';
      if (field === 'Escenario') return capacityView === 'reference' ? 'REFERENCIA' : 'MONTAJE';
      if (field === 'Referencia / Ítem') return 'REF-003N';
      if (field === 'Diámetro') return '3"';
      if (field === 'Fecha corte') return new Date().toISOString().slice(0, 10);
      if (field === 'Horas efectivas') return '160.00';
      if (field === 'Kg producidos') return '182600.00';
      if (field === 'Kg/h') return '1141.25';
      if (field === 'Origen') return selected.key === 'products' || selected.key === 'itemMappings' ? 'ERP' : 'PLANTILLA APS';
      if (field === 'Última actualización') return new Date().toISOString().slice(0, 10);
      if (field === 'Familia de laminado') return 'Laminado estructural';
      if (field === 'Espesor') return '50';
      if (field === 'Espesor (mil)') return '50';
      if (field === 'Espesor (mm)') return '1.27';
      return `Ejemplo ${field}`;
    };
    const fields = selected.key === 'capacities' ? capacityTemplateFields : selectedFields;
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([fields, fields.map(exampleValue)]);
    sheet['!cols'] = fields.map((field) => ({ wch: Math.min(32, Math.max(12, field.length + 3)) }));
    const instructions = XLSX.utils.aoa_to_sheet([
      [`Plantilla de importación · ${selected.title}`],
      ['Reemplace la fila de ejemplo y conserve los encabezados.'],
      ['La capacidad puede registrarse por montaje (MONTAJE) o por referencia/ítem (REFERENCIA).'],
      ['Kg/h se calcula automáticamente como Kg producidos ÷ Horas efectivas.'],
      ['Origen identifica si el dato proviene de la plantilla, una vista SQL, la API MES o la API ERP.'],
    ]);
    instructions['!cols'] = [{ wch: 115 }];
    XLSX.utils.book_append_sheet(workbook, sheet, selected.title.slice(0, 31));
    XLSX.utils.book_append_sheet(workbook, instructions, 'Instrucciones');
    XLSX.writeFile(workbook, `Plantilla_Importacion_${selected.title.replace(/[^a-z0-9]+/gi, '_')}.xlsx`);
  }
  async function importCurrentMaster(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !selected) return;
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });
      const canonical = (value: unknown) => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const fields = selected.key === 'capacities' ? capacityTemplateFields : selectedFields;
      const fieldByCanonical = Object.fromEntries(fields.map((field) => [canonical(field), field]));
      const headers = Object.keys(rows[0] ?? {}).map(canonical);
      const derivedFields = selected.key === 'capacities' ? ['Kg/h'] : [];
      const missing = fields.filter((field) => field !== 'Espesor (mm)' && !derivedFields.includes(field) && !headers.includes(canonical(field)));
      if (missing.length) { window.alert(`La plantilla no contiene las columnas requeridas: ${missing.join(', ')}.`); return; }
      const identityField = selected.key === 'processTypes' ? 'Proceso' : selected.key === 'capacities' || selected.key === 'itemMappings' ? 'Máquina' : selected.key === 'products' ? 'Código item' : fields.includes('Código') ? 'Código' : fields.includes('Referencia') ? 'Referencia' : fields[0];
      const existingValues = new Set((records[selected.key] ?? []).map((record) => getRecordIdentity(selected.key, identityField, record)).filter(Boolean));
      const importedValues = new Set<string>();
      const imported: RecordItem[] = [];
      const rejectedReasons: string[] = [];
      let rejected = 0;
      rows.forEach((row, rowIndex) => {
        const values = Object.fromEntries(Object.entries(row).map(([key, value]) => [fieldByCanonical[canonical(key)] ?? key, value]));
        const normalizedValues = normalizeRecord(values, selected.key);
        const identity = String(normalizedValues[identityField] ?? '').trim();
        const capacityHours = selected.key === 'capacities' ? parseDecimalValue(normalizedValues['Horas efectivas']) : 0;
        const capacityKilograms = selected.key === 'capacities' ? parseDecimalValue(normalizedValues['Kg producidos']) : 0;
        const capacityMissing = selected.key === 'capacities' ? ['Planta', 'Escenario', 'Máquina', 'Montaje', 'Código de montaje', 'Fecha corte', 'Horas efectivas', 'Kg producidos', ...(String(normalizedValues.Escenario).toUpperCase() === 'REFERENCIA' ? ['Referencia / Ítem'] : [])].filter((field) => !String(normalizedValues[field] ?? '').trim()) : [];
        const capacityInvalid = selected.key === 'capacities' && (!Number.isFinite(capacityHours) || capacityHours <= 0 || !Number.isFinite(capacityKilograms) || capacityKilograms < 0);
        const incompleteCapacity = selected.key === 'capacities' && (capacityMissing.length > 0 || capacityInvalid);
        const normalizedIdentity = getRecordIdentity(selected.key, identityField, normalizedValues);
        if (!identity || incompleteCapacity || existingValues.has(normalizedIdentity) || importedValues.has(normalizedIdentity)) {
          rejected += 1;
          if (selected.key === 'capacities') {
            const reason = capacityMissing.length ? `faltan: ${capacityMissing.join(', ')}` : capacityInvalid ? 'horas efectivas o kg producidos no válidos' : existingValues.has(normalizedIdentity) || importedValues.has(normalizedIdentity) ? 'registro repetido para la misma clave y fecha' : 'fila sin identidad';
            rejectedReasons.push(`Fila ${rowIndex + 2}: ${reason}`);
          }
          return;
        }
        importedValues.add(normalizedIdentity);
        imported.push(normalizedValues);
      });
      if (!imported.length) { window.alert(selected.key === 'capacities' && rejectedReasons.length ? `No se importaron capacidades.\n${rejectedReasons.slice(0, 8).join('\n')}` : 'No se importaron registros nuevos. Revise los códigos y las columnas de la plantilla.'); return; }
      setRecords((current) => ({ ...current, [selected.key]: [...(current[selected.key] ?? []), ...imported] }));
      window.alert(`Importación completada: ${imported.length} ${selected.key === 'capacities' ? 'capacidades' : 'registros'} agregados${rejected ? `. Filas omitidas: ${rejected}.\n${selected.key === 'capacities' ? rejectedReasons.slice(0, 5).join('\n') : ''}` : '.'}`);
    } catch {
      window.alert('No fue posible leer el archivo. Seleccione un Excel .xlsx o .xls válido.');
    }
  }
  async function importMontages(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(firstSheet, { defval: '' });
      const canonical = (value: unknown) => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const aliases: Record<string, string> = { codigo: 'Código', montaje: 'Montaje', familiadelaminado: 'Familia de laminado', espesor: 'Espesor', setupbase: 'Setup base', planta: 'Planta', proceso: 'Proceso', maquina: 'Máquina' };
      const headers = Object.keys(rows[0] ?? {}).map(canonical);
      const required = ['codigo', 'montaje', 'familiadelaminado', 'espesor', 'setupbase', 'planta', 'proceso', 'maquina'];
      const missing = required.filter((header) => !headers.includes(header));
      if (missing.length) { window.alert(`La plantilla no contiene las columnas requeridas: ${missing.map((item) => aliases[item]).join(', ')}.`); return; }
      const imported: RecordItem[] = [];
      const rejected: string[] = [];
      const existingCodes = new Set((records.montages ?? []).map((record) => String(record.Código ?? '').trim().toLowerCase()).filter(Boolean));
      const importedCodes = new Set<string>();
      rows.forEach((row, index) => {
        const values = Object.fromEntries(Object.entries(row).map(([key, value]) => [aliases[canonical(key)] ?? key, value]));
        const code = String(values.Código ?? '').trim();
        const name = String(values.Montaje ?? '').trim();
        if (!code || !name) { rejected.push(`fila ${index + 2}: código o montaje vacío`); return; }
        const normalizedCode = code.toLowerCase();
        if (existingCodes.has(normalizedCode) || importedCodes.has(normalizedCode)) { rejected.push(`${code}: código repetido`); return; }
        importedCodes.add(normalizedCode);
        imported.push(normalizeRecord({ ...values, Código: code, Montaje: name }, 'montages'));
      });
      if (!imported.length) { window.alert(`No se importaron registros. ${rejected.length ? rejected.slice(0, 5).join('\n') : 'El archivo no tiene filas válidas.'}`); return; }
      setRecords((current) => ({ ...current, montages: [...(current.montages ?? []), ...imported] }));
      window.alert(`Importación completada: ${imported.length} montajes agregados${rejected.length ? `. Filas omitidas: ${rejected.length}.` : '.'}`);
    } catch {
      window.alert('No fue posible leer el archivo. Seleccione un Excel .xlsx o .xls válido.');
    }
  }

  const tableGridStyle = { gridTemplateColumns: `38px repeat(${visibleFields.length}, minmax(90px, 1fr)) 150px` };
  return <section className="masters-page">
    <div className="masters-intro"><div className="masters-intro-copy"><p className="kicker">CAPÍTULO 1 · CONFIGURACIÓN APS</p><h2>Maestros del sistema</h2><p>Catálogos que alimentan la programación automática, las restricciones y el gemelo digital.</p></div><span className="master-status"><i /> {visibleMasterDefinitions.length} maestros disponibles</span></div>
    <div className="master-layout"><div className="master-grid">{visibleMasters.map((master) => <button className={`master-card ${selectedKey === master.key ? 'chosen' : ''}`} onClick={() => openMaster(master)} key={master.key}><span className="master-number">{master.number}</span><div><b>{master.title}</b><p>{master.description}</p><small>{(records[master.key] ?? []).length} registros · Fuente: {master.source}</small></div><strong>→</strong></button>)}</div>
      <div className="master-side"><div className="panel erp-panel"><div className="head"><div><p className="kicker">INTEGRACIÓN MES / ERP</p><h2>Siesa ERP y MES</h2></div><span className="integration-dot" /></div><p className="side-copy">Configura una fuente JSON para actualizar Capacidades. La plantilla Excel continúa disponible como respaldo.</p><label>Endpoint de integración<input value={erpUrl} onChange={(event) => setErpUrl(event.target.value)} placeholder="https://api.empresa.com/aps/capacidades" /></label><label>Origen de los datos<select value={integrationSource} onChange={(event) => setIntegrationSource(event.target.value as 'API MES' | 'API ERP')}><option>API MES</option><option>API ERP</option></select></label><button className="secondary" onClick={() => setErpStatus(erpUrl ? `Endpoint listo · ${integrationSource}` : 'Ingresa un endpoint')}>Validar conexión</button><small className="erp-status">{erpStatus}</small><div className="source-row"><span>Siesa SQL / vista</span><em>Preparado</em></div><div className="source-row"><span>MES industrial</span><em>Preparado</em></div><div className="source-row"><span>Supabase</span><em>Guardado automático</em></div></div><div className="panel rules-panel"><p className="kicker">ORDEN DE CONSTRUCCIÓN</p><h2>Después de los maestros</h2><ol><li>Restricciones de máquina y ruta</li><li>Calendarios y capacidad finita</li><li>Motor forward y backward</li><li>Reprogramación con eventos MES</li></ol></div></div>
    </div>
    {selected && <div className={`master-detail panel ${editingIndex !== null ? 'editing-active' : ''}`}><div className="detail-head"><div><p className="kicker">MAESTRO {selected.number}</p><h2>{selected.title}</h2><p>{selected.key === 'thicknesses' ? 'Catálogo de espesores nominales de fabricación de tubería, expresados en pulgadas y milímetros.' : selected.key === 'laminateFamilies' ? 'Catálogo genérico de familias de laminado para los montajes.' : selected.description}</p></div><div className="detail-head-actions"><input ref={montageImportRef} type="file" accept=".xlsx,.xls" onChange={importCurrentMaster} hidden /><button type="button" className="export-button import-button" onClick={() => montageImportRef.current?.click()}>↑ {selected.key === 'capacities' ? 'Importar capacidades' : 'Importar Excel'}</button><button type="button" className="export-button" onClick={downloadCurrentTemplate}>↓ {selected.key === 'capacities' ? 'Plantilla capacidades' : 'Plantilla Excel'}</button><button type="button" className="export-button" onClick={exportCurrentMaster}>↓ Exportar Excel</button>{selected.key === 'capacities' && <button type="button" className="export-button capacity-sync-button" onClick={() => void syncCapacitiesFromIntegration}>Sincronizar fuente</button>}{(selected.key === 'products' || selected.key === 'itemMappings') && <button type="button" className="export-button capacity-sync-button" onClick={() => void syncReferencesFromIntegration}>Sincronizar ERP</button>}<button className="ghost" onClick={() => { setSelectedKey(null); setEditingIndex(null); setForm({}); }}>Cerrar</button></div></div>
      {(selected.fields.includes('Planta') || selected.key === 'montages') && <div className="detail-filter"><label>Filtrar por planta<select value={plantFilter} onChange={(event) => { setPlantFilter(event.target.value); setProcessFilter('Todas'); setMachineFilter('Todas'); setMontageFilter('Todas'); setForm({}); setEditingIndex(null); }}><option>Todas</option>{plantCatalog.map((plant) => <option value={`${plant.code} · ${plant.name}`} key={plant.code}>{plant.code} · {plant.name}</option>)}</select></label>{selected.key === 'capacities' && <label>Vista de capacidad<select value={capacityView} onChange={(event) => { setCapacityView(event.target.value as CapacityView); setForm({}); setEditingIndex(null); }}><option value="montage">Montaje por máquina</option><option value="reference">Referencia / ítem</option></select></label>}{(selected.key === 'montages' || selected.key === 'itemMappings') && <><label>Filtrar por proceso<select value={processFilter} onChange={(event) => { setProcessFilter(event.target.value); setMachineFilter('Todas'); }}><option>Todas</option>{(plantFilter === 'Todas' ? processOptions : montageProcessOptions).map((process) => <option value={process} key={process}>{process}</option>)}</select></label><label>Filtrar por máquina<select value={machineFilter} onChange={(event) => setMachineFilter(event.target.value)}><option>Todas</option>{(selected.key === 'itemMappings' ? mappingMachineOptions : machineOptions).map((machine) => <option value={machine} key={machine}>{machine}</option>)}</select></label><label>Filtrar por montaje<select value={montageFilter} onChange={(event) => setMontageFilter(event.target.value)}><option>Todas</option>{montageFilterOptions.map((montage) => <option value={montage} key={montage}>{montage}</option>)}</select></label></>}</div>}
      {selected.key === 'montages' && <div className="machine-montage-summary"><div className="machine-montage-summary-head"><div><p className="kicker">RESUMEN DE MONTAJES POR MÁQUINA</p><span>{machineFilter === 'Todas' ? 'Montajes configurados según planta y proceso' : `Detalle de ${machineFilter}`}</span></div><strong>{machineMontageSummary.reduce((total, item) => total + item.montageCount, 0)} montajes</strong></div><div className="machine-summary-grid">{machineMontageSummary.length ? machineMontageSummary.map((item) => <div className={`machine-summary-card ${machineFilter === item.machine ? 'active' : ''}`} key={item.machine}><span>{item.machine}</span><strong>{item.montageCount}</strong><small>montajes · {item.thicknessCount} espesores · {item.recordCount} configuraciones</small></div>) : <p className="machine-summary-empty">No hay montajes configurados para los filtros seleccionados.</p>}</div></div>}
      {selected.key === 'capacities' && <div className="capacity-summary"><div><p className="kicker">RESUMEN DE RENDIMIENTO</p><span>{capacityView === 'montage' ? 'Montaje por máquina' : 'Referencia / ítem'} · datos listos para MES/ERP</span><small className="capacity-sync-status">{capacitySyncStatus}</small></div><div className="capacity-summary-values"><strong><b>{capacitySummaryRecords.length}</b> registros</strong><strong><b>{capacitySummaryMachines}</b> máquinas</strong><strong><b>{capacitySummaryKilograms.toLocaleString('es-CO', { maximumFractionDigits: 2 })}</b> kg producidos</strong><strong><b>{capacitySummaryHours > 0 ? (capacitySummaryKilograms / capacitySummaryHours).toLocaleString('es-CO', { maximumFractionDigits: 2 }) : '—'}</b> kg/h promedio</strong></div></div>}
      <div className="detail-table"><div className="detail-row detail-header" style={tableGridStyle}><b>#</b>{visibleFields.map((field) => <b key={field}>{field}</b>)}<b>Acciones</b></div>{filteredRecords.map((record, index) => <div className={`detail-row ${record.__blocked ? 'blocked-row' : ''}`} style={tableGridStyle} key={`${selected.key}-${index}`}><span>{index + 1}</span>{visibleFields.map((field) => <span key={field}>{record[field] ?? '—'}</span>)}<span className="row-actions"><button className="icon-action" title="Editar registro" aria-label="Editar registro" onClick={() => editRecord(index)}><ActionGlyph type="edit" /></button><button className="icon-action" title="Duplicar registro" aria-label="Duplicar registro" onClick={() => duplicateRecord(index)}><ActionGlyph type="duplicate" /></button><button className="icon-action" title={record.__blocked ? 'Desbloquear registro' : 'Bloquear registro'} aria-label={record.__blocked ? 'Desbloquear registro' : 'Bloquear registro'} onClick={() => toggleBlocked(index)}><ActionGlyph type={record.__blocked ? 'unlock' : 'block'} /></button><button className="icon-action delete-action" title="Eliminar registro" aria-label="Eliminar registro" onClick={() => deleteRecord(index)}><ActionGlyph type="delete" /></button></span></div>)}</div><div className="detail-total">Total de registros: {filteredRecords.length}<span className="save-status" role="status"><i />{saveStatus}</span></div>
     <form ref={editFormRef} className="record-form" onSubmit={saveRecord}>{visibleFields.map((field) => field === 'Código item' && (selected.key === 'products' || selected.key === 'itemMappings') ? <span className="editable-select"><input key={field} list="product-code-options" aria-label={field} placeholder="Código item ERP" value={form[field] || ''} onChange={(event) => setForm({ ...form, [field]: event.target.value.toUpperCase() })} /><datalist id="product-code-options">{productCodeOptions.map((code) => <option value={code} key={code} />)}</datalist></span> : field === 'Referencia' && (selected.key === 'products' || selected.key === 'itemMappings') ? <span className="editable-select"><input key={field} list="product-reference-options" aria-label={field} placeholder="Referencia ERP" value={form[field] || ''} onChange={(event) => setForm({ ...form, Referencia: event.target.value.toUpperCase() })} /><datalist id="product-reference-options">{referenceOptions.map((reference) => <option value={reference} key={reference} />)}</datalist></span> : field === 'Planta' && selected.key === 'itemMappings' ? <select key={field} aria-label={field} value={form[field] || (plantFilter !== 'Todas' ? selectedPlantCode : '')} onChange={(event) => setForm({ ...form, Planta: event.target.value })}><option value="">Planta</option>{plantCatalog.map((plant) => <option value={plant.code} key={plant.code}>{plant.code} · {plant.name}</option>)}</select> : field === 'Proceso' && selected.key === 'itemMappings' ? <select key={field} aria-label={field} value={form[field] || ''} onChange={(event) => setForm({ ...form, Proceso: event.target.value })}><option value="">Proceso</option>{processOptions.map((process) => <option value={process} key={process}>{process}</option>)}</select> : field === 'Máquina' && selected.key === 'itemMappings' ? <select key={field} aria-label={field} value={form[field] || ''} onChange={(event) => setForm({ ...form, Máquina: event.target.value, Montaje: '', 'Código de montaje': '' })}><option value="">Máquina</option>{mappingMachineOptions.map((machine) => <option value={machine} key={machine}>{machine}</option>)}</select> : field === 'Código de montaje' && selected.key === 'itemMappings' ? <input key={field} aria-label={field} placeholder="Código de montaje" value={mappingMontageCode} readOnly /> : field === 'Montaje' && selected.key === 'itemMappings' ? <select key={field} aria-label={field} value={form[field] || ''} onChange={(event) => { const montage = event.target.value; const matchingMontage = mappingMontageRecords.find((record) => normalizeIdentity(record.Montaje) === normalizeIdentity(montage)); setForm({ ...form, Montaje: montage, 'Código de montaje': matchingMontage?.Código || '' }); }}><option value="">Montaje</option>{mappingMontageOptions.map((montage) => <option value={montage} key={montage}>{montage}</option>)}</select> : field === 'Estado de mapeo' && selected.key === 'itemMappings' ? <select key={field} aria-label={field} value={form[field] || 'PENDIENTE'} onChange={(event) => setForm({ ...form, 'Estado de mapeo': event.target.value })}><option>PENDIENTE</option><option>VALIDADO</option><option>ERROR</option></select> : field === 'Origen' && (selected.key === 'products' || selected.key === 'itemMappings') ? <select key={field} aria-label={field} value={form[field] || 'ERP'} onChange={(event) => setForm({ ...form, Origen: event.target.value })}><option>ERP</option><option>API ERP</option><option>VISTA SQL</option><option>APS</option></select> : field === 'Última actualización' && (selected.key === 'products' || selected.key === 'itemMappings') ? <input key={field} type="date" aria-label={field} value={form[field] || new Date().toISOString().slice(0, 10)} onChange={(event) => setForm({ ...form, 'Última actualización': event.target.value })} /> : field === 'Código' && selected.key === 'thicknesses' ? <input key={field} placeholder="Código" value={thicknessCode(form['Espesor (in)'])} readOnly /> : field === 'Código' && selected.key === 'montages' ? <span className="editable-select"><input key={field} list="montage-code-options" aria-label={field} placeholder="Código del montaje" value={form.Código || ''} onChange={(event) => setForm({ ...form, Código: event.target.value.toUpperCase() })} /><datalist id="montage-code-options">{montageCodeOptions.map((code) => <option value={code} key={code} />)}</datalist></span> : field === 'Proceso' && selected.key === 'machines' ? <select key={field} aria-label={field} value={form[field] || ''} onChange={(event) => setForm({ ...form, [field]: event.target.value })}><option value="">Proceso</option>{processOptions.map((process) => <option value={process} key={process}>{process}</option>)}</select> : field === 'Máquina' && selected.key === 'capacities' ? <select key={field} aria-label={field} value={form[field] || ''} onChange={(event) => { const machine = event.target.value; setForm({ ...form, Máquina: machine, ...(form.Máquina !== machine ? { Montaje: '', 'Código de montaje': '' } : {}) }); }}><option value="">Seleccione máquina</option>{capacityMachineOptions.map((machine) => <option value={machine} key={machine}>{machine}</option>)}</select> : field === 'Montaje' && selected.key === 'capacities' ? <select key={field} aria-label={field} value={form[field] || ''} onChange={(event) => { const montage = event.target.value; const matchingMontage = capacityMontageRecords.find((record) => normalizeIdentity(record.Montaje) === normalizeIdentity(montage)); setForm({ ...form, Montaje: montage, 'Código de montaje': matchingMontage?.Código || '' }); }}><option value="">Seleccione montaje</option>{capacityMontageOptions.map((montage) => <option value={montage} key={montage}>{montage}</option>)}</select> : field === 'Código de montaje' && selected.key === 'capacities' ? <input key={field} aria-label={field} placeholder="Código de montaje" value={capacityMontageCode} readOnly /> : field === 'Referencia / Ítem' && selected.key === 'capacities' ? <span className="editable-select"><input key={field} list="capacity-reference-options" aria-label={field} placeholder="Referencia o ítem" value={form[field] || ''} onChange={(event) => setForm({ ...form, 'Referencia / Ítem': event.target.value.toUpperCase() })} /><datalist id="capacity-reference-options">{referenceOptions.map((reference) => <option value={reference} key={reference} />)}</datalist></span> : field === 'Máquina' && selected.key === 'montages' ? <span className="editable-select"><input key={field} list="machine-options" aria-label={field} placeholder="Seleccione o escriba una máquina" value={form[field] || ''} onChange={(event) => setForm({ ...form, Máquina: event.target.value })} /><datalist id="machine-options">{machineOptions.map((machine) => <option value={machine} key={machine} />)}</datalist></span> : field === 'Montaje' && selected.key === 'montages' ? <span className="editable-select"><input key={field} list="montage-options" aria-label={field} placeholder="Seleccione o escriba un montaje" value={form[field] || ''} onChange={(event) => setForm({ ...form, Montaje: event.target.value })} /><datalist id="montage-options">{montageOptions.map((montage) => <option value={montage} key={montage} />)}</datalist></span> : field === 'Tipo de laminado' && selected.key === 'montages' ? <select key={field} aria-label={field} value={form[field] || ''} onChange={(event) => setForm({ ...form, 'Tipo de laminado': event.target.value })}><option value="">Seleccione laminado</option>{familyOptions.map((family) => <option value={family} key={family}>{family}</option>)}</select> : field === 'Familia de laminado' && (selected.key === 'montages' || selected.key === 'thicknesses') ? <select key={field} aria-label={field} value={form[field] || ''} onChange={(event) => setForm({ ...form, [field]: event.target.value })}><option value="">Familia de laminado</option>{familyOptions.map((family) => <option value={family} key={family}>{family}</option>)}</select> : field === 'Espesor' && selected.key === 'montages' ? <select key={field} aria-label={field} value={form[field] || ''} onChange={(event) => { const inches = event.target.value; setForm({ ...form, Espesor: inches, 'Espesor (mm)': inches ? (Number(inches) * 25.4).toFixed(2) : '' }); }}><option value="">Espesor (in)</option>{thicknessOptions.map((thickness) => <option value={thickness} key={thickness}>{thickness} in</option>)}</select> : field === 'Espesor (in)' && selected.key === 'thicknesses' ? <input key={field} type="number" step="0.001" min="0" placeholder="Espesor (in)" value={form[field] || ''} onChange={(event) => { const inches = event.target.value; setForm({ ...form, 'Espesor (in)': inches, 'Espesor (mm)': inches ? (Number(inches) * 25.4).toFixed(2) : '' }); }} /> : field === 'Espesor (mm)' && (selected.key === 'thicknesses' || selected.key === 'montages') ? <input key={field} placeholder={field} value={form[field] || ''} readOnly /> : field === 'Fecha corte' && selected.key === 'capacities' ? <input key={field} type="date" aria-label={field} value={form[field] || ''} onChange={(event) => setForm({ ...form, 'Fecha corte': event.target.value })} /> : field === 'Horas efectivas' && selected.key === 'capacities' ? <input key={field} type="number" min="0" step="0.01" placeholder="Horas efectivas" value={form[field] || ''} onChange={(event) => setForm({ ...form, 'Horas efectivas': event.target.value })} /> : field === 'Kg producidos' && selected.key === 'capacities' ? <input key={field} type="number" min="0" step="0.01" placeholder="Kg producidos" value={form[field] || ''} onChange={(event) => setForm({ ...form, 'Kg producidos': event.target.value })} /> : field === 'Kg/h' && selected.key === 'capacities' ? <input key={field} placeholder="Kg/h (calculado)" value={form['Kg/h'] || formKilogramsPerHour} readOnly /> : field === 'Origen' && selected.key === 'capacities' ? <select key={field} aria-label={field} value={form[field] || 'PLANTILLA APS'} onChange={(event) => setForm({ ...form, Origen: event.target.value })}><option>PLANTILLA APS</option><option>VISTA SQL</option><option>API MES</option><option>API ERP</option></select> : field === 'Estado' ? <select key={field} aria-label={field} value={form[field] || ''} onChange={(event) => setForm({ ...form, [field]: event.target.value })}><option value="">Estado</option>{statusOptions.map((status) => <option value={status} key={status}>{status}</option>)}</select> : <input key={field} placeholder={field} value={form[field] || ''} onChange={(event) => setForm({ ...form, [field]: event.target.value })} />)}<button type="submit" className="secondary save-action">{editingIndex === null ? '+ Crear registro' : 'Guardar cambios'}</button>{editingIndex !== null && <button type="button" className="cancel-action" onClick={() => { setEditingIndex(null); setForm({}); }}>Cancelar</button>}</form>
    </div>}
    {deleteRequest && <div className="confirm-overlay" role="presentation" onMouseDown={(event) => { if (event.currentTarget === event.target) setDeleteRequest(null); }}><div className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="delete-dialog-title"><p className="kicker">CONFIRMACIÓN</p><h2 id="delete-dialog-title">Eliminar registro</h2><p>Confirma que deseas eliminar este registro del maestro:</p><strong>{[masterDefinitions.find((item) => item.key === deleteRequest.masterKey)?.title, deleteRequest.record.Código, deleteRequest.record.Montaje, deleteRequest.record.Referencia].filter(Boolean).join(' · ')}</strong><small>Esta acción no se puede deshacer.</small><div className="confirm-dialog-actions"><button type="button" className="cancel-action" onClick={() => setDeleteRequest(null)}>Cancelar</button><button type="button" className="delete-confirm" onClick={confirmDelete}>Eliminar registro</button></div></div></div>}
  </section>;
}
