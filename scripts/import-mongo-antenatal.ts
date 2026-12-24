import 'dotenv/config';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

type MongoDoc = Record<string, unknown> & { _id?: { $oid?: string } | string; uid?: unknown };
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');
const mongoExport = process.env.MONGOEXPORT_PATH ?? (process.platform === 'win32' ? 'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongoexport.exe' : 'mongoexport');
const mongoUri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'hospital-mongo-antenatal-'));
const pool = new pg.Pool({ connectionString });

function exportCollection(collection: string, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(mongoExport, ['--uri', mongoUri, '--db=ofm', `--collection=${collection}`, '--jsonArray', `--out=${file}`], { stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`mongoexport failed for ofm.${collection} with code ${code}`)));
  });
}

function mongoId(doc: MongoDoc, fallback: string): string {
  const value = typeof doc._id === 'string' ? doc._id : doc._id?.$oid;
  return value || fallback;
}
function stringValue(value: unknown): string {
  return value == null ? '' : String(value);
}
function jsonWithoutPatientCredentials(doc: MongoDoc): string {
  const safe = { ...doc };
  for (const key of ['password', 'otp', 'otpTimestamp', 'emailVerified']) delete safe[key];
  return JSON.stringify(safe);
}
function value(doc: MongoDoc, key: string): string { return stringValue(doc[key]); }
function numberValue(doc: MongoDoc, key: string): number | null { const candidate=doc[key];if(candidate===null||candidate===undefined||candidate==='')return null;const parsed=Number(candidate);return Number.isFinite(parsed)?parsed:null; }

const profileFields: [string, string][] = [
  ['subscription', 'subscribe'], ['center', 'center'], ['special_points', 'specialPoints'], ['sect', 'sect'], ['tribe', 'tribe'],
  ['spouse_phone', 'spousePhone'], ['next_of_kin_address', 'nextOfKinAddress'], ['date_of_booking', 'dateOfBooking'],
  ['occupation', 'occupation'], ['education_level', 'educationLevel'], ['marital_status', 'maritalStatus'], ['age_at_marriage', 'ageAtMarriage'],
  ['lmp', 'LMP'], ['edd_by_uss', 'eddByUss'], ['edd_date', 'eddDate'], ['average_monthly_family_income', 'AverageMonthlyFamilyIncome'],
  ['heart_disease', 'heartDisease'], ['kidney_disease', 'kidneyDisease'], ['diabetes', 'Diabetes'], ['chest_disease', 'ChestDisease'],
  ['covid', 'Covid'], ['previous_pregnancies', 'PreviousePregnancies'], ['no_of_living_children', 'NoOfLivingChildren'], ['number_of_operations', 'NumberOfOperations'],
];
const operationFields: [string, string][] = [
  ['event_type', 'eventType'], ['date_of_birth', 'dateOfBirth'], ['duration_of_pregnancy', 'durationOfPregnancy'], ['birth_weight', 'birthWeight'],
  ['complication_in_pregnancy', 'complicationInPregnancy'], ['complication_in_labour', 'complicationIInLabour'], ['puer_premium', 'puerPremium'],
  ['age_at_death', 'ageAtDeath'], ['cause_of_death', 'causeOfDeath'],
];
const recordFields: [string, string][] = [
  ['date', 'date'], ['height_of_fundus', 'heightOfFundus'], ['presenting_part_to_brim', 'presentingPartToBrim'],
  ['presentation_and_position', 'presentationAndPosition'], ['oedema', 'oedema'], ['foetal_heart', 'foetalHeart'], ['urine', 'urine'],
  ['bp', 'BP'], ['weight', 'weight'], ['hb', 'HB'], ['remark', 'remark'], ['initial_of_examiner', 'initialOfExaminer'], ['return_note', 'Return'],
];
const assessmentFields: [string, string][] = [
  ['letter', 'letter'], ['special_investigation', 'specialInvestigation'], ['urinary_symptoms', 'urinarySymptoms'], ['history_preg', 'historyPreg'],
  ['vomiting', 'vomiting'], ['vaginal_discharge', 'vaginalDischarge'], ['swelling_of_ankles', 'swellingOfAnkles'], ['bleeding', 'bleeding'],
  ['other_symptoms', 'otherSymptoms'], ['general_condition', 'generalCondition'], ['oedema', 'oedema'], ['anaemia', 'anaemia'],
  ['respiratory_system', 'respiratorySystem'], ['cardiovascular_system', 'cardiovascularSystem'], ['abdomen', 'abdomen'], ['spleen', 'spleen'],
  ['liver', 'liver'], ['preliminary', 'preliminary'], ['height', 'height'], ['weight', 'weight'], ['feet', 'feet'], ['inches', 'inches'],
  ['st', 'ST'], ['lbs', 'LBS'], ['bp', 'BP'], ['albumin', 'albumin'], ['sugar', 'sugar'], ['breast_nipples', 'breastNipples'],
  ['hb', 'HB'], ['rh', 'RH'], ['genotype', 'genotype'], ['uss', 'USS'], ['blood_group', 'bloodGroup'], ['chest_xray', 'chestXray'],
  ['examiner', 'examiner'], ['comments', 'comments'], ['pelvic_assessment', 'pelvicAssessment'], ['special_instruction', 'specialInstruction'],
];

try {
  const patientFile = path.join(tempDir, 'patients.json');
  const assessmentFile = path.join(tempDir, 'antenatals.json');
  const labourFile = path.join(tempDir, 'labour.json');
  const babyFile = path.join(tempDir, 'babies.json');
  await Promise.all([exportCollection('patients', patientFile), exportCollection('antenatals', assessmentFile),exportCollection('labour',labourFile),exportCollection('babies',babyFile)]);
  const patients = JSON.parse(await readFile(patientFile, 'utf8')) as MongoDoc[];
  const assessments = JSON.parse(await readFile(assessmentFile, 'utf8')) as MongoDoc[];
  const labourDocs = JSON.parse(await readFile(labourFile,'utf8')) as MongoDoc[];
  const babyDocs = JSON.parse(await readFile(babyFile,'utf8')) as MongoDoc[];
  const sourceProfiles=patients.filter(patient=>profileFields.some(([,key])=>value(patient,key).trim()!=='')).length;
  const sourceOperations=patients.reduce((total,patient)=>total+(Array.isArray(patient.operations)?patient.operations.length:0),0);
  const sourceRecords=patients.reduce((total,patient)=>total+(Array.isArray(patient.anteNatalRecords)?patient.anteNatalRecords.length:0),0);
  const sourceAssessments=assessments.length;
  const sourceLabourRows=labourDocs.reduce((total,doc)=>total+(Array.isArray(doc.labour)?doc.labour.length:0),0);
  const sourceBabyRows=babyDocs.reduce((total,doc)=>total+(Array.isArray(doc.baby)?doc.baby.length:0),0);
  const client = await pool.connect();
  let profileCount = 0, operationCount = 0, recordCount = 0, assessmentCount = 0,labourCount=0,babyCount=0;
  let unmatchedPatients = 0, unmatchedAssessments = 0,unmatchedLabour=0,unmatchedBaby=0;
  try {
    await client.query('BEGIN');
    const knownPatients = await client.query<{ id: string; mongo_id: string | null; source_uid: string | null }>("SELECT id,mongo_id,mongo_data->>'uid' AS source_uid FROM patients");
    const patientsBySourceId = new Map<string, string>();
    for (const p of knownPatients.rows) {
      if (p.mongo_id) patientsBySourceId.set(p.mongo_id, p.id);
      if (p.source_uid) patientsBySourceId.set(p.source_uid, p.id);
    }
    for (const patient of patients) {
      const patientMongoId = mongoId(patient, '');
      const patientId = patientsBySourceId.get(patientMongoId);
      if (!patientId) { unmatchedPatients++; continue; }
      if (profileFields.some(([, sourceKey]) => value(patient, sourceKey).trim() !== '')) {
        const columns = profileFields.map(([column]) => column);
        const assignments = columns.map(column => `${column}=EXCLUDED.${column}`).join(',');
        const values = [patientId, patientMongoId, ...profileFields.map(([, key]) => value(patient, key)), jsonWithoutPatientCredentials(patient)];
        const placeholders = values.map((_, index) => index < 2 ? `$${index + 1}` : index === values.length - 1 ? `$${index + 1}::jsonb` : `$${index + 1}`).join(',');
        await client.query(`INSERT INTO antenatal_profiles(patient_id,source_mongo_id,${columns.join(',')},source_data) VALUES(${placeholders}) ON CONFLICT(patient_id) DO UPDATE SET source_mongo_id=EXCLUDED.source_mongo_id,${assignments},source_data=EXCLUDED.source_data,updated_at=now()`, values);
        profileCount++;
      }
      const operations = Array.isArray(patient.operations) ? patient.operations as MongoDoc[] : [];
      for (const [position, operation] of operations.entries()) {
        const sourceId = mongoId(operation, `${patientMongoId}:operation:${position}`);
        const values = [patientId, sourceId, value(operation, 'uid'), position, ...operationFields.map(([, key]) => value(operation, key)), JSON.stringify(operation)];
        const columns = operationFields.map(([column]) => column);
        const placeholders = values.map((_, index) => index === values.length - 1 ? `$${index + 1}::jsonb` : `$${index + 1}`).join(',');
        await client.query(`INSERT INTO antenatal_operations(patient_id,source_mongo_id,source_uid,position,${columns.join(',')},source_data) VALUES(${placeholders}) ON CONFLICT(source_mongo_id) DO UPDATE SET patient_id=EXCLUDED.patient_id,source_uid=EXCLUDED.source_uid,position=EXCLUDED.position,${columns.map(c=>`${c}=EXCLUDED.${c}`).join(',')},source_data=EXCLUDED.source_data`, values);
        operationCount++;
      }
      const records = Array.isArray(patient.anteNatalRecords) ? patient.anteNatalRecords as MongoDoc[] : [];
      for (const [position, record] of records.entries()) {
        const sourceId = mongoId(record, `${patientMongoId}:record:${position}`);
        const values = [patientId, sourceId, value(record, 'uid'), position, ...recordFields.map(([, key]) => value(record, key)), JSON.stringify(record)];
        const columns = recordFields.map(([column]) => column);
        const placeholders = values.map((_, index) => index === values.length - 1 ? `$${index + 1}::jsonb` : `$${index + 1}`).join(',');
        await client.query(`INSERT INTO antenatal_records(patient_id,source_mongo_id,source_uid,position,${columns.join(',')},source_data) VALUES(${placeholders}) ON CONFLICT(source_mongo_id) DO UPDATE SET patient_id=EXCLUDED.patient_id,source_uid=EXCLUDED.source_uid,position=EXCLUDED.position,${columns.map(c=>`${c}=EXCLUDED.${c}`).join(',')},source_data=EXCLUDED.source_data`, values);
        recordCount++;
      }
    }
    for (const assessment of assessments) {
      const sourceId = mongoId(assessment, '');
      if (!sourceId) continue;
      const sourceUid = value(assessment, 'uid');
      const patientId = patientsBySourceId.get(sourceUid) ?? null;
      if (!patientId) unmatchedAssessments++;
      const columns = assessmentFields.map(([column]) => column);
      const values = [patientId, sourceId, sourceUid, ...assessmentFields.map(([, key]) => value(assessment, key)), JSON.stringify(assessment)];
      const placeholders = values.map((_, index) => index === values.length - 1 ? `$${index + 1}::jsonb` : `$${index + 1}`).join(',');
      await client.query(`INSERT INTO antenatal_assessments(patient_id,source_mongo_id,source_uid,${columns.join(',')},source_data) VALUES(${placeholders}) ON CONFLICT(source_mongo_id) DO UPDATE SET patient_id=EXCLUDED.patient_id,source_uid=EXCLUDED.source_uid,${columns.map(c=>`${c}=EXCLUDED.${c}`).join(',')},source_data=EXCLUDED.source_data,updated_at=now()`, values);
      assessmentCount++;
    }
    for(const doc of labourDocs){const patientId=patientsBySourceId.get(value(doc,'uid'));if(!patientId){unmatchedLabour++;continue}const entries=Array.isArray(doc.labour)?doc.labour as MongoDoc[]:[];for(const [position,row] of entries.entries()){const sourceId=mongoId(row,`${mongoId(doc,'')}:labour:${position}`);await client.query(`INSERT INTO antenatal_labour_records(patient_id,source_mongo_id,source_uid,position,date,bp,rr,temperature,contraction,intensity,fhr,pr,ve,staff_id,source_data) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb) ON CONFLICT(source_mongo_id) DO UPDATE SET patient_id=EXCLUDED.patient_id,source_uid=EXCLUDED.source_uid,position=EXCLUDED.position,date=EXCLUDED.date,bp=EXCLUDED.bp,rr=EXCLUDED.rr,temperature=EXCLUDED.temperature,contraction=EXCLUDED.contraction,intensity=EXCLUDED.intensity,fhr=EXCLUDED.fhr,pr=EXCLUDED.pr,ve=EXCLUDED.ve,staff_id=EXCLUDED.staff_id,source_data=EXCLUDED.source_data`,[patientId,sourceId,value(doc,'uid'),position,value(row,'date'),value(row,'BP'),numberValue(row,'RR'),numberValue(row,'temperature'),numberValue(row,'contraction'),numberValue(row,'intensity'),numberValue(row,'FHR'),numberValue(row,'PR'),numberValue(row,'VE'),value(row,'staffID'),JSON.stringify(row)]);labourCount++}}
    for(const doc of babyDocs){const patientId=patientsBySourceId.get(value(doc,'uid'));if(!patientId){unmatchedBaby++;continue}const entries=Array.isArray(doc.baby)?doc.baby as MongoDoc[]:[];for(const [position,row] of entries.entries()){const sourceId=mongoId(row,`${mongoId(doc,'')}:baby:${position}`);await client.query(`INSERT INTO antenatal_baby_vitals(patient_id,source_mongo_id,source_uid,position,date,pulse,respiratory,temperature,height,weight,bmi,spo,oxygen,rbs,hc,staff_id,source_data) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb) ON CONFLICT(source_mongo_id) DO UPDATE SET patient_id=EXCLUDED.patient_id,source_uid=EXCLUDED.source_uid,position=EXCLUDED.position,date=EXCLUDED.date,pulse=EXCLUDED.pulse,respiratory=EXCLUDED.respiratory,temperature=EXCLUDED.temperature,height=EXCLUDED.height,weight=EXCLUDED.weight,bmi=EXCLUDED.bmi,spo=EXCLUDED.spo,oxygen=EXCLUDED.oxygen,rbs=EXCLUDED.rbs,hc=EXCLUDED.hc,staff_id=EXCLUDED.staff_id,source_data=EXCLUDED.source_data`,[patientId,sourceId,value(doc,'uid'),position,value(row,'date'),numberValue(row,'pulse'),numberValue(row,'repiratory'),numberValue(row,'temperature'),numberValue(row,'height'),numberValue(row,'weight'),numberValue(row,'BMI'),numberValue(row,'spo'),numberValue(row,'oxygen'),numberValue(row,'RBS'),numberValue(row,'HC'),value(row,'staffID'),JSON.stringify(row)]);babyCount++}}
    await client.query("INSERT INTO audit_events(event_type,target_type,details) VALUES('antenatal.mongo_imported','MongoDB ofm',$1)", [JSON.stringify({ profileCount, operationCount, recordCount, assessmentCount, labourCount,babyCount, unmatchedPatients, unmatchedAssessments,unmatchedLabour,unmatchedBaby })]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  console.log(JSON.stringify({ patientsRead: patients.length, sourceProfiles,profilesImported: profileCount,sourceOperations,operationsImported: operationCount,sourceRecords,antenatalRecordsImported: recordCount,sourceAssessments,assessmentsImported: assessmentCount,sourceLabourRows,labourRecordsImported:labourCount,sourceBabyRows,babyVitalsImported:babyCount, unmatchedPatients, unmatchedAssessments,unmatchedLabour,unmatchedBaby }, null, 2));
} finally {
  await pool.end();
  await rm(tempDir, { recursive: true, force: true });
}
