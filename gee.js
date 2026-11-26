// gee.js
import { JWT } from 'google-auth-library';
import { readFileSync } from 'fs';
import { GoogleAuth } from 'google-auth-library';
import ee from '@google/earthengine';

const privateKey = JSON.parse(readFileSync('private-key.json'));

const authClient = new JWT({
  email: privateKey.client_email,
  key: privateKey.private_key,
  scopes: ['https://www.googleapis.com/auth/earthengine.readonly']
});

// Só resolve depois do ee.initialize: antes disso ee.Reducer etc. ainda não existem, e o
// servidor (que espera esta função antes do app.listen) responderia com erro às primeiras análises.
export async function authenticateEE() {
  await authClient.authorize();
  await new Promise((resolve, reject) => {
    ee.data.authenticateViaPrivateKey(privateKey, () => {
      ee.initialize(null, null, () => {
        console.log('Earth Engine inicializado com sucesso');
        resolve();
      }, (err) => {
        console.error('Erro ao inicializar Earth Engine:', err);
        reject(err);
      });
    }, (err) => {
      console.error('Erro na autenticação Earth Engine:', err);
      reject(err);
    });
  });
}

export { ee };