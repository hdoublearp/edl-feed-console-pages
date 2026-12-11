// Feed storage and its network security perimeter for the GitHub Pages edition.
// deploy.sh deploys this only for the pieces it was asked to create: a storage account that
// already exists is never part of a deployment (createStorage is false then), so none of its
// settings can be changed from here. The workflow identity, its federated credential and the
// role assignments are made by deploy.sh itself, so a setup made by hand can be picked up.

param location string = resourceGroup().location

@description('Feed storage account. Created when createStorage is true; otherwise only referred to.')
param storageAccount string

@description('Resource group of the storage account, when it already exists somewhere else.')
param storageResourceGroup string = resourceGroup().name

param feedContainer string = 'ioc'
param ledgerContainer string = 'edl-ledger'

@description('Create the storage account and its two containers.')
param createStorage bool = false

@description('Let the firewall read the feed container without credentials. The ledger container stays private.')
param anonymousFeedRead bool = false

@description('Create (or bring in line) the network security perimeter and put the storage account inside it.')
param createPerimeter bool = false
param perimeterName string = 'edl-console-nsp'
param perimeterProfile string = 'edl-console-nsp-profile'

@description('Public address ranges allowed to reach the storage account: the firewall that reads the feeds, and anyone who manages the blobs directly. The workflow admits itself for each run.')
param feedReaderCidrs array = []

@description('Enforced: only the perimeter rules admit traffic. Learning: rules are evaluated and logged, and the storage account\'s own network settings still apply.')
@allowed(['Enforced', 'Learning'])
param perimeterAccessMode string = 'Enforced'

// ---------------------------------------------------------------- storage

resource account 'Microsoft.Storage/storageAccounts@2023-05-01' = if (createStorage) {
  name: storageAccount
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    accessTier: 'Hot'
    allowSharedKeyAccess: false          // no account keys or SAS: Entra identities only
    defaultToOAuthAuthentication: true
    allowBlobPublicAccess: anonymousFeedRead
    allowCrossTenantReplication: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = if (createStorage) {
  parent: account
  name: 'default'
  properties: {
    deleteRetentionPolicy: { enabled: true, days: 7 }           // a deleted feed blob can be restored for a week
    containerDeleteRetentionPolicy: { enabled: true, days: 7 }
  }
}

resource feeds 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = if (createStorage) {
  parent: blobService
  name: feedContainer
  properties: {
    publicAccess: anonymousFeedRead ? 'Blob' : 'None'           // 'Blob': read a blob by URL; listing stays closed
  }
}

resource ledger 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = if (createStorage) {
  parent: blobService
  name: ledgerContainer
  properties: {
    publicAccess: 'None'                                        // names and reasons: never public
  }
}

// ---------------------------------------------------------------- perimeter

resource perimeter 'Microsoft.Network/networkSecurityPerimeters@2024-07-01' = if (createPerimeter) {
  name: perimeterName
  location: location
}

resource profile 'Microsoft.Network/networkSecurityPerimeters/profiles@2024-07-01' = if (createPerimeter) {
  parent: perimeter
  name: perimeterProfile
  location: location
}

resource readers 'Microsoft.Network/networkSecurityPerimeters/profiles/accessRules@2024-07-01' = if (createPerimeter && !empty(feedReaderCidrs)) {
  parent: profile
  name: 'AllowFeedReaders'
  location: location
  properties: {
    direction: 'Inbound'
    addressPrefixes: feedReaderCidrs
  }
}

resource association 'Microsoft.Network/networkSecurityPerimeters/resourceAssociations@2024-07-01' = if (createPerimeter) {
  parent: perimeter
  name: '${storageAccount}-assoc'
  location: location
  properties: {
    privateLinkResource: {
      id: resourceId(storageResourceGroup, 'Microsoft.Storage/storageAccounts', storageAccount)
    }
    profile: {
      id: profile.id
    }
    accessMode: perimeterAccessMode
  }
  dependsOn: [
    account
    readers
  ]
}

output profileId string = createPerimeter ? profile.id : ''
