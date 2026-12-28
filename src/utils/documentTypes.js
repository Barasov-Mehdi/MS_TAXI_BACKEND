/** Sürücü sənədlərinin növləri (model və servis üçün ortaq). */
const DOC_TYPES = ['ID_FRONT', 'ID_BACK', 'LICENSE_FRONT', 'LICENSE_BACK', 'TECH_FRONT', 'TECH_BACK'];

/** Taksi icazə sənədləri (AYNA): istəyə bağlı. Hesabın təsdiqi üçün tələb olunan 6 şəklə daxil deyil. */
const OPTIONAL_DOC_TYPES = ['PERMIT', 'CARD', 'TRAINING', 'TAX'];

const DOC_LABELS = {
  ID_FRONT: 'Şəxsiyyət vəsiqəsi (ön)',
  ID_BACK: 'Şəxsiyyət vəsiqəsi (arxa)',
  LICENSE_FRONT: 'Sürücülük vəsiqəsi (ön)',
  LICENSE_BACK: 'Sürücülük vəsiqəsi (arxa)',
  TECH_FRONT: 'Texniki pasport (ön)',
  TECH_BACK: 'Texniki pasport (arxa)',
  PERMIT: 'Buraxılış vəsiqəsi',
  CARD: 'Buraxılış kartı',
  TRAINING: 'Xüsusi hazırlıq şəhadətnaməsi',
  TAX: 'Vergi ödəyicisi şəhadətnaməsi',
};

module.exports = { DOC_TYPES, OPTIONAL_DOC_TYPES, DOC_LABELS };
