package secretbox

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strings"
)

type Box struct {
	aead cipher.AEAD
	key  []byte
}

func New(key string) (*Box, error) {
	raw, err := decodeKey(strings.TrimSpace(key))
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(raw)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Box{aead, raw}, nil
}

func decodeKey(key string) ([]byte, error) {
	if raw, err := hex.DecodeString(key); err == nil && len(raw) == 32 {
		return raw, nil
	}
	if raw, err := base64.StdEncoding.DecodeString(key); err == nil && len(raw) == 32 {
		return raw, nil
	}
	return nil, errors.New("the encryption key must be 32 bytes, as 64 hex digits or base64")
}

func (b *Box) Derive(purpose string) string {
	mac := hmac.New(sha256.New, b.key)
	mac.Write([]byte(purpose))
	return hex.EncodeToString(mac.Sum(nil))
}

func (b *Box) Seal(plain, context string) []byte {
	nonce := make([]byte, b.aead.NonceSize())
	rand.Read(nonce)
	return b.aead.Seal(nonce, nonce, []byte(plain), []byte(context))
}

func (b *Box) Open(sealed []byte, context string) (string, error) {
	size := b.aead.NonceSize()
	if len(sealed) < size {
		return "", errors.New("the stored credential is damaged; enter it again")
	}
	plain, err := b.aead.Open(nil, sealed[:size], sealed[size:], []byte(context))
	if err != nil {
		return "", errors.New("a stored credential does not open with this encryption key; restore the key or enter the credential again")
	}
	return string(plain), nil
}
