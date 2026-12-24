# Landmark AI & Retrieval Research Papers (Bibliographic Metadata)
Source: arXiv.org bibliographic metadata & self-authored concise summaries
License: CC0 1.0 Universal (Public Domain Dedication — arXiv metadata is CC0)

## Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks (arXiv:2005.11401)
Authors: Patrick Lewis, Ethan Perez, Aleksandra Piktus, Fabio Petroni, Vladimir Karpukhin, Naman Goyal, Heinrich Kuttler, Mike Lewis, Wen-tau Yih, Tim Rocktaschel, Sebastian Riedel, Douwe Kiela.
Summary: Introduces RAG models combining parametric sequence-to-sequence memory with non-parametric dense vector retrieval over Wikipedia. Demonstrates improved factual accuracy, provenance, and updatability on open-domain QA without retraining the base model.

## Attention Is All You Need (arXiv:1706.03762)
Authors: Ashish Vaswani, Noam Shazeer, Niki Parmar, Jakob Uszkoreit, Llion Jones, Aidan N. Gomez, Lukasz Kaiser, Illia Polosukhin.
Summary: Proposes the Transformer architecture relying solely on multi-head self-attention mechanisms rather than recurrence or convolutions. Enables high parallelization during training and became the foundation for modern large language models.

## ReAct: Synergizing Reasoning and Acting in Language Models (arXiv:2210.03629)
Authors: Shunyu Yao, Jeffrey Zhao, Dian Yu, Nan Du, Izhak Shafran, Karthik Narasimhan, Yuan Cao.
Summary: Interleaves chain-of-thought reasoning traces with task-specific tool actions, allowing models to query external knowledge sources, observe results, and dynamically refine plans to reduce hallucination and error propagation.

## Dense Passage Retrieval for Open-Domain Question Answering (arXiv:2004.04906)
Authors: Vladimir Karpukhin, Barlas Oguz, Sewon Min, Patrick Lewis, Ledell Wu, Sergey Edunov, Danqi Chen, Wen-tau Yih.
Summary: Trains a dual-encoder architecture using in-batch negatives to embed questions and passages into a shared dense vector space, substantially outperforming BM25 alone on open-domain QA benchmarks.

## LoRA: Low-Rank Adaptation of Large Language Models (arXiv:2106.09685)
Authors: Edward J. Hu, Yelong Shen, Phillip Wallis, Zeyuan Allen-Zhu, Yuanzhi Li, Shean Wang, Lu Wang, Weizhu Chen.
Summary: Freezes pretrained transformer weights and injects trainable rank-decomposition matrices into attention layers, reducing trainable parameters by orders of magnitude while matching full fine-tuning quality with zero inference latency overhead.
